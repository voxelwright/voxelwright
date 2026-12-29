//! World, sector, edit-buffer, Bay pack/overlay, hero, and ground-query FFI exports (#1499).

use super::{INSTANCE, prune_phone_ground_edits, reclaim_edits_scratch};
use crate::*;

/// What a cell of a material weighs against water, set from outside while the core runs (#264: a kernel table as
/// data). 0 or less puts back the engine's own. Returns what it weighs now.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn material_weighs(material: u32, value: f32) -> f32 {
    kinds::set_weighs((material & 255) as u8, value)
}

/// Room for edits of `words` whole numbers (see `read_edits`); write them at the address returned. They stay for every call until asked for again.
#[unsafe(no_mangle)]
pub extern "C" fn edits_room(words: usize) -> *mut i32 {
    INSTANCE.with_borrow_mut(|i| {
        i.edits.clear();
        if words == 0 {
            if i.edits.capacity() > 16_384 {
                i.edits.shrink_to(0);
            }
        } else if i.edits.capacity() > 131_072 && words <= 32_768 {
            i.edits.shrink_to(32_768);
        }
        i.edits.resize(words, 0);
        i.edits.as_mut_ptr()
    })
}

/// The edits in the room as one edit of rows that leaves a column of sectors the same in the copy `lod` times
/// coarser when it is put after every ball and blast among them (`scratch::merged`): the column from `x0`, `z0` up
/// to `x1`, `z1` in the finest cells. Returns how many words it is; they are at `merged_words`.
#[unsafe(no_mangle)]
pub extern "C" fn merge_rows(lod: u32, x0: i32, x1: i32, z0: i32, z1: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let i = &mut *i;
        let rows = merged_encoded(&i.edits, lod, [x0, x1], [z0, z1], &mut i.run_buf, &mut i.box_buf);
        reclaim_edits_scratch(&mut i.edits);
        if i.run_buf.capacity() > 4096 {
            i.run_buf.shrink_to(4096);
        }
        if i.box_buf.capacity() > 1024 {
            i.box_buf.shrink_to(1024);
        }
        i.merged.clear();
        let need = 2 + rows.len() * 5;
        if i.merged.capacity() > 65_536 && need <= 16_384 {
            i.merged.shrink_to(16_384);
        }
        if i.merged.capacity() < need {
            i.merged.reserve_exact(need - i.merged.len());
        }
        i.merged.extend([2, rows.len() as i32]);
        for r in rows {
            i.merged.extend([r.x0, r.x1, r.y, r.z, r.kind as i32]);
        }
        i.merged.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn merged_words() -> *const i32 {
    INSTANCE.with_borrow(|i| i.merged.as_ptr())
}

/// Diagnostic counters for Wasm linear-memory ownership (#255, #541):
/// `0` packs count, `1` packs bytes, `2` edits/merged scratch bytes, `3` ground edits bytes,
/// `4` ground `Sector::Bits` count, `5` ground `Kept::Cells` count, `6` ground total sectors, `7` `fine_buf` bytes,
/// `8` ground edit index bytes, `9` ground sectors heap bytes, `10` ground kept+scratch heap bytes,
/// `11` bodies list heap bytes, `12` bodies queues/out/rested heap bytes, `13` bodies subsystems heap bytes,
/// `14` thread-local `SUPPORT_SCRATCH` bytes, `15` extra Bay state bytes, `16` `ground.edits.len()`,
/// `17` edit index key count, `18` total `ground.kept.len()`, `19` `bodies.rested.len()`.
#[unsafe(no_mangle)]
pub extern "C" fn core_mem_stat(which: u32) -> usize {
    match which {
        0 => bay::packs_mem().0,
        1 => bay::packs_mem().1,
        2 => INSTANCE.with_borrow(|i| {
            (i.edits.capacity() + i.merged.capacity() + i.tree.capacity()) * 4
                + i.run_buf.capacity() * std::mem::size_of::<scratch::Run>()
                + i.box_buf.capacity() * std::mem::size_of::<scratch::BoxRun>()
        }),
        3 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.mem_stats().0)),
        4 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.mem_stats().1)),
        5 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.mem_stats().2)),
        6 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.mem_stats().3)),
        7 => INSTANCE.with_borrow(|i| i.fine_buf.heap_bytes()),
        8 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.edit_index_bytes())),
        9 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.sectors_heap_bytes())),
        10 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.kept_heap_bytes())),
        11 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.list_heap_bytes())),
        12 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.queues_heap_bytes())),
        13 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.subsystems_heap_bytes())),
        14 => support::scratch_mem_bytes(),
        15 => bay::extra_mem_bytes(),
        16 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.edits.len())),
        17 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.edit_index_keys())),
        18 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.ground.kept_entries_count())),
        19 => INSTANCE.with_borrow(|i| i.bodies.as_ref().map_or(0, |b| b.rested.len())),
        20 => INSTANCE.with_borrow(|i| i.nav.heap_bytes()),
        21 => landmarks::house_cache_bytes(),
        22 => landmarks::house_built_count(),
        23 => landmarks::house_build_failures(),
        _ => 0,
    }
}

/// Whether cells may hold finer cells (#259, the page's `bricks`): not, until told. Where they may not, an edit of
/// tag 3 or 4 changes nothing in any copy, and each sector it is made with counts it in `fine_refused`.
#[unsafe(no_mangle)]
pub extern "C" fn fine_cells(on: u32) {
    INSTANCE.with_borrow_mut(|i| {
        i.scratch.finer = on != 0;
        // Only update the solver's world if this instance already holds one (#255: sector workers call `fine_cells` on
        // every column ask and must not allocate a full `Bodies` solver just to store a flag they never use).
        if let Some(b) = i.bodies.as_mut() {
            let g = &mut b.ground;
            if g.scratch.finer != (on != 0) {
                g.scratch.finer = on != 0;
                g.forget_all();
            }
        }
    })
}

/// In how many of the finest boxes a generated building's cells may hold quarters: 0, 1 or 2, and 2 until told
/// (`Scratch::house_quarters`). Said before the first sector is made: what is made already stays as it is.
#[unsafe(no_mangle)]
pub extern "C" fn house_quarters(boxes: u32) {
    INSTANCE.with_borrow_mut(|i| i.scratch.house_quarters = boxes);
}

/// How many edits of finer cells the sector last made by `make_sector` refused whole: the switch is off, or the
/// sector's limits (scratch.rs `FINE_BLOCKS`, `TREE_WORDS`).
#[unsafe(no_mangle)]
pub extern "C" fn fine_refused() -> u32 {
    INSTANCE.with_borrow(|i| i.scratch.refused)
}

/// Generate once for either writer. A known solid needs no grid in browser builds.
pub(crate) fn fill_sector(i: &mut super::Instance, sx: i32, sy: i32, sz: i32, lod: u32) -> Option<tree::Kind> {
    i.finer_of = None;
    // O(1) short-circuit for unedited underground Bay sectors that are guaranteed 100% uniform `EARTH`,
    // avoiding ~2 ms per underground sector of dense 64^3 fill + octree encoding (#1654).
    if i.edits.is_empty()
        && !crate::podium::on()
        && crate::bay::on()
        && crate::bay::is_uniform_earth_sector(sx, sy, sz, lod)
    {
        let earth = kinds::kind(kinds::EARTH, kinds::OWN);
        i.scratch.refused = 0;
        #[cfg(feature = "offline-tools")]
        {
            if i.scratch.cells.len() != tree::CELLS {
                i.scratch.cells.resize(tree::CELLS, earth);
            } else {
                i.scratch.cells.fill(earth);
            }
            i.scratch.fine_of.clear();
        }
        return Some(earth);
    }
    i.scratch.quarter_compact = true;
    fill_encoded(&mut i.scratch, sx, sy, sz, lod, &i.edits, &mut i.run_buf, &mut i.box_buf);
    if i.run_buf.capacity() > 4096 {
        i.run_buf.shrink_to(4096);
    }
    if i.box_buf.capacity() > 1024 {
        i.box_buf.shrink_to(1024);
    }
    None
}

/// Makes a sector. Returns how many words its tree is: 0 for all air, 1 for all one kind (that kind is the one word), else the tree. The words are at `tree_words`.
#[unsafe(no_mangle)]
pub extern "C" fn make_sector(sx: i32, sy: i32, sz: i32, lod: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let i = &mut *i;
        if i.tree.capacity() > 131_072 {
            i.tree = Vec::new();
        }
        if let Some(k) = fill_sector(i, sx, sy, sz, lod) {
            i.tree.clear();
            i.tree.push(u32::from(k));
            return 1;
        }
        match tree::encode_fine_with_words(&i.scratch.cells, &i.scratch.fine_of, &i.scratch.fine, i.scratch.fine_q(), i.scratch.fine_words(), &mut i.tree) {
            Whole::Empty => 0,
            Whole::Uniform(kind) => {
                i.tree.clear();
                i.tree.push(kind as u32);
                1
            }
            Whole::Tree(words) => words,
        }
    })
}

/// What the sector last made by `make_sector` draws on top at one of its columns (`cx`, `cz` in its cells, 0..64), at
/// one of that column's 8 x 8 sub-columns (`sub` = sx + 8 sz): the top of the highest solid cell or finer cell, in
/// eighths of the sector's cells from its floor, plus one, in the high 16 bits, and that cell's kind in the low 16, or
/// 0 where the column is all air. Only cells under `below` (in the sector's cells) are read, so what hangs over a road
/// (a crown, a wire) is not its top. For checks that read what each level of detail draws (sf/check-streets.mjs, #1114).
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn sector_top8(cx: u32, cz: u32, sub: u32, below: u32) -> u32 {
    use tree::{at, SIDE};
    INSTANCE.with_borrow(|i| {
        let s = &i.scratch;
        let (cx, cz, sub) = (cx as usize, cz as usize, sub as usize);
        if cx >= SIDE || cz >= SIDE || sub >= 64 || s.cells.len() != tree::CELLS {
            return 0;
        }
        for y in (0..SIDE.min(below as usize)).rev() {
            let n = at(cx, y, cz);
            let cell = s.cells[n];
            if cell == 0 {
                continue;
            }
            if cell & kinds::FINE == 0 {
                return ((y * 8 + 8 + 1) << 16 | cell as usize) as u32;
            }
            let Some(&slot) = s.fine_of.get(&(n as u32)) else {
                return ((y * 8 + 8 + 1) << 16 | (cell & !kinds::FINE) as usize) as u32;
            };
            if slot & crate::scratch::QUARTER_SLOT_BIT != 0 {
                let Some(q) = s.fine_q().get((slot & !crate::scratch::QUARTER_SLOT_BIT) as usize) else {
                    return ((y * 8 + 8 + 1) << 16 | (cell & !kinds::FINE) as usize) as u32;
                };
                let qx = (sub % 8) / 2;
                let qz = (sub / 8) / 2;
                for sy in (0..8).rev() {
                    let k = q[qx + 4 * qz + 16 * (sy / 2)];
                    if k != 0 {
                        return ((y * 8 + sy + 1 + 1) << 16 | k as usize) as u32;
                    }
                }
            } else {
                let Some(block) = s.fine.get(slot as usize) else {
                    return ((y * 8 + 8 + 1) << 16 | (cell & !kinds::FINE) as usize) as u32;
                };
                for sy in (0..8).rev() {
                    let k = block[sub % 8 + 8 * (sub / 8) + 64 * sy];
                    if k != 0 {
                        return ((y * 8 + sy + 1 + 1) << 16 | k as usize) as u32;
                    }
                }
            }
        }
        0
    })
}

pub(crate) fn fill_finer(i: &mut super::Instance, sx: i32, sy: i32, sz: i32, fine: u32) {
    use tree::{at, SIDE};
    let parent = [sx >> fine, sy >> fine, sz >> fine];
    if i.finer_of != Some(parent) {
        fill(&mut i.scratch, parent[0], parent[1], parent[2], 0, &[]);
        i.finer_of = Some(parent);
    }
    // This magnified grid carries no nested blocks, just like tree::encode.
    let part = SIDE >> fine;
    let off = [sx, sy, sz].map(|v| (v & ((1 << fine) - 1)) as usize * part);
    i.finer.resize(tree::CELLS, 0);
    for y in 0..SIDE {
        for z in 0..SIDE {
            for x in 0..SIDE {
                i.finer[at(x, y, z)] = i.scratch.cells[at(off[0] + (x >> fine), off[1] + (y >> fine), off[2] + (z >> fine))] & !kinds::FINE;
            }
        }
    }
}

/// Makes a sector of cells finer than the world's (#259, an experiment): one 2^`fine`-th each way of the sector of the
/// world's own cells it lies in, every cell of that written 2^`fine` times each way. `sx`, `sy`, `sz` count sectors of
/// the finer cells. It holds no more shape than the world's cells do: it is what a finer box round the eye would hold
/// where nothing fine has been made, and so what such a box costs to make, keep and march. No edits are applied.
#[unsafe(no_mangle)]
pub extern "C" fn make_finer(sx: i32, sy: i32, sz: i32, fine: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        fill_finer(i, sx, sy, sz, fine);
        match tree::encode(&i.finer, &mut i.tree) {
            Whole::Empty => 0,
            Whole::Uniform(kind) => {
                i.tree.clear();
                i.tree.push(kind as u32);
                1
            }
            Whole::Tree(words) => words,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn tree_words() -> *const u32 {
    INSTANCE.with_borrow(|i| i.tree.as_ptr())
}

thread_local! {
    /// The last `world_dig_sphere`: its rows as `Runs` words (x0, x1, y, z, kind) and what it gives.
    static DIG: std::cell::RefCell<(Vec<i32>, [u32; subsurface::RESOURCES])> = const { std::cell::RefCell::new((Vec::new(), [0; subsurface::RESOURCES])) };
}

/// The top of the bedrock in this world's cells: ground at this height or lower is never emptied (#2540).
#[unsafe(no_mangle)]
pub extern "C" fn world_bedrock_y() -> i32 {
    subsurface::local_bedrock_y()
}

/// What digging a ball out of the ground here would empty, edits and all: nothing is changed, the page sends the rows
/// as an edit. Returns how many rows there are, 0 where there is nothing to dig. They are at `dig_runs_words`, five
/// words each, and the cells taken of each `ResourceKind` at `dig_yield_words`, six words.
#[unsafe(no_mangle)]
pub extern "C" fn world_dig_sphere(cx: i32, cy: i32, cz: i32, r: i32) -> usize {
    let dig = INSTANCE.with_borrow_mut(|i| {
        let ground = &mut moving(i).ground;
        let bay = bay::on();
        let plain = kinds::kind(kinds::EARTH, kinds::OWN);
        let kind_at = |x: i32, y: i32, z: i32| {
            let k = ground.kind_no_alloc(x, y, z);
            // The solver tells the made-up town's deep ground as plain earth.
            if bay || podium::on() || k != plain { k } else { subsurface::strata_kind(x, y, z, city::ground(x, z), plain, 1) }
        };
        let deep = |[sx, sy, sz]: [i32; 3]| bay && !podium::on() && bay::is_uniform_earth_sector(sx, sy, sz, 0);
        let lift = world_source::origin().origin_cells[1];
        subsurface::carve_dig_sphere([cx, cy, cz], r, lift, kind_at, city::ground, deep)
    });
    DIG.with_borrow_mut(|(words, yields)| {
        words.clear();
        words.extend(dig.runs.iter().flat_map(|r| [r.x0, r.x1, r.y, r.z, i32::from(r.kind)]));
        *yields = dig.yields;
    });
    dig.runs.len()
}

#[unsafe(no_mangle)]
pub extern "C" fn dig_runs_words() -> *const i32 {
    DIG.with_borrow(|d| d.0.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn dig_yield_words() -> *const u32 {
    DIG.with_borrow(|d| d.1.as_ptr())
}

/// The sectors of a column of sectors worth making: writes the first and last to the address returned. Below is earth, above is air.
#[unsafe(no_mangle)]
pub extern "C" fn sector_span(sx: i32, sz: i32, lod: u32) -> *const i32 {
    INSTANCE.with_borrow_mut(|i| {
        let (lo, hi) = city::span(sx, sz, lod);
        i.out[0] = lo;
        i.out[1] = hi;
        i.out.as_ptr()
    })
}

/// Room for the bytes of a pack of the Bay (#373, bay.rs): write them at the address returned, then `bay_load` or `bay_cook`.
#[unsafe(no_mangle)]
pub extern "C" fn bay_room(bytes: usize) -> *mut u8 {
    bay::room(bytes)
}

/// Pre-cooks raw `BAY1` bytes in `bay_room` into a flat `BAYC` buffer (all clean/repair/index passes already applied)
/// so main, mover, and sector cores ingest the tile in sub-millisecond time via `bay_load`. Returns cooked byte length
/// (read from `bay_cooked()`), or -1 on invalid bytes.
#[unsafe(no_mangle)]
pub extern "C" fn bay_cook(strip_wires: i32) -> i32 {
    bay::cook(strip_wires != 0)
}

/// Address of the cooked `BAYC` bytes last written by `bay_cook`.
#[unsafe(no_mangle)]
pub extern "C" fn bay_cooked() -> *const u8 {
    bay::cooked_ptr()
}

/// Takes the pack in the room: from then on this core's world is the Bay's, not the town's. Returns how many packs
/// it holds, or -1 where the bytes are not a pack. Every core that makes or asks about the same world must hold
/// the same packs.
#[unsafe(no_mangle)]
pub extern "C" fn bay_load() -> i32 {
    load_bay(true)
}

/// Takes a pack for a possible relocation without changing the active edit-pruning focus.
#[unsafe(no_mangle)]
pub extern "C" fn bay_load_staged() -> i32 {
    load_bay(false)
}

fn load_bay(update_focus: bool) -> i32 {
    let held = bay::load();
    // Invalidate `make_finer`'s cached parent sector so it never serves pre-load cells.
    // What sleeps over a fine pack that has come stands on the ground as it now is (sleep.rs `ground_came`, #370).
    // Only in a core that moves anything: most only make sectors, and are given no solver for this.
    INSTANCE.with_borrow_mut(|i| {
        i.finer_of = None;
        if let Some((lo, hi, gstep)) = bay::came() {
            if update_focus && gstep <= 10 && !i.explicit_focus {
                i.last_focus_xz = Some([lo[0].midpoint(hi[0]), lo[1].midpoint(hi[1])]);
            }
            if let Some(b) = i.bodies.as_mut() {
                b.ground_came(lo, hi, Some(gstep));
            }
            if update_focus && gstep <= 10 {
                prune_phone_ground_edits(i);
            }
        }
    });
    held
}

/// Makes this core's world the Bay's with no pack held yet (bay.rs `begin`): packs then come and go.
#[unsafe(no_mangle)]
pub extern "C" fn bay_begin() {
    bay::begin();
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// Null on invalid size or allocation failure. The caller may retry with coverage alone.
#[unsafe(no_mangle)]
pub extern "C" fn bay_marks_room(bytes: usize) -> *mut u8 {
    bay::marks_room(bytes)
}

/// Takes the road's marks from the street graph in the room (`bay_marks_room`; bay.rs `marks`): every core of a world is told
/// the same before its sectors are made. Returns how many segments it holds, or -1 where the bytes are not marks.
#[unsafe(no_mangle)]
pub extern "C" fn bay_marks() -> i32 {
    let n = bay::marks();
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// The local road survey for the primary visibility pass (#1406).
#[unsafe(no_mangle)]
pub extern "C" fn bay_road_field(x: i32, z: i32) -> *const f32 {
    bay::road::field(x, z)
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_road_field_words() -> usize { bay::road::field_words() }

/// Install the compact subset used for render relief and foot placement.
/// Return a segment count, -1 for invalid data, -2 to retry after memory
/// pressure, or -3 when page indexing would exceed the work budget.
#[unsafe(no_mangle)]
pub extern "C" fn bay_road_finish() -> i32 { bay::load_marks(true) }

/// Sound calls this only after a footfall has found live asphalt. Reject
/// other decks and cuts, and check overhead cover before adding a splash.
#[unsafe(no_mangle)]
pub extern "C" fn world_road_step(x: f64, z: f64, y: i32, rain: f32) -> u32 {
    let (ix, iz) = (x.floor() as i32, z.floor() as i32);
    let (fx, fz) = ((x - x.floor()) as f32, (z - z.floor()) as f32);
    let cell = [ix, y, iz];
    let Some((_, runoff)) = bay::road::profile(cell, fx, fz) else { return 0 };
    let c = bay::road::contact(cell, fx, fz, [0.0; 2], |_, _| true);
    if c.on_iron() { return 1; }
    if rain > 0.15 && c.pooling(cell, fx, fz, rain, runoff) * rain > 0.5
        && INSTANCE.with_borrow_mut(|i| moving(i).ground.under(ix, y + 320, iz, 317) == i32::MIN)
    { return 2; }
    0
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_road_epoch() -> u32 { bay::pack_gen() }

/// Refine an existing height query for a shoe or a drawn tyre. A live
/// material check rejects edits even when the new floor has the old height.
#[unsafe(no_mangle)]
pub extern "C" fn world_road_top(x: f64, z: f64, top: i32) -> f32 {
    if !bay::on() || top == i32::MIN { return top as f32; }
    let (ix, iz) = (x.floor() as i32, z.floor() as i32);
    let laid = INSTANCE.with_borrow_mut(|i| moving(i).ground.kind_no_alloc(ix, top - 1, iz));
    let (fx, fz) = ((x - x.floor()) as f32, (z - z.floor()) as f32);
    let cell = [ix, top - 1, iz];
    let Some((h, _)) = bay::road::profile_on(laid, cell, fx, fz) else { return top as f32 };
    if crate::kinds::material(laid) != crate::kinds::ASPHALT { return h; }
    h + bay::road::contact(cell, fx, fz, [0.0; 2], |_, _| true).lift()
}

/// Takes surveyed kerb polylines from the street graph in the room (`bay_room`; bay.rs `kerbs`): every core of a world
/// is told the same before its sectors are made so sidewalks follow surveyed edges at sub-cell precision. Returns how
/// many polylines it holds, or -1 where the bytes are not kerbs.
#[unsafe(no_mangle)]
pub extern "C" fn bay_kerbs() -> i32 {
    let n = bay::kerbs();
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// Takes surveyed elevated bridges, viaducts, ramps and piers in the room (`bay_room`; bay.rs `bridges`): every core
/// of a world is told the same before its sectors are made (#228). Returns span count, or -1 on invalid bytes.
#[unsafe(no_mangle)]
pub extern "C" fn bay_bridges() -> i32 {
    let n = bay::bridges();
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// Elevated bridge deck driving-surface top cell (`top_g + 1`, matching `feet_at`) at `(x, z)` for OSM `layer`,
/// or `i32::MIN` when no bridge deck at that layer covers `(x, z)` (#228, #1505).
#[unsafe(no_mangle)]
pub extern "C" fn bay_bridge_y(x: i32, z: i32, layer: i32) -> i32 {
    use crate::world_source::{StreamedPackSource, VoxelWorldSource};
    StreamedPackSource.bridge_y(x, z, layer)
}

/// Streamed tunnel driving-surface top cell (`floor_g + 1`, matching `feet_at` & `bay_bridge_y`)
/// when `(x, z)` lies inside a loaded `TUN1` tunnel bore, or `i32::MIN` outside (#352, #1505).
#[unsafe(no_mangle)]
pub extern "C" fn bay_tunnel_y(x: i32, z: i32) -> i32 {
    use crate::world_source::{StreamedPackSource, VoxelWorldSource};
    StreamedPackSource.tunnel_y(x, z)
}

/// Lets go of one pack, named by where its ground starts and how far apart its samples are. Returns how many are held.
/// What sleeps on it sleeps on (sleep.rs: a pack that leaves takes the knowing of the ground, not the ground).
#[unsafe(no_mangle)]
pub extern "C" fn bay_drop(x0: i32, z0: i32, gstep: i32) -> i32 {
    let n = bay::drop(x0, z0, gstep);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// A landmark stands here (#450, bay.rs `hero`): its rule's sort, where its frame's middle is (x, z, cells), its foot's
/// height (cells) and its turn (millionths of a radian, from x towards z). Every core of a world is told the same,
/// before its sectors are made. 0 where no rule has that sort.
#[unsafe(no_mangle)]
pub extern "C" fn bay_hero(sort: u32, x: i32, z: i32, foot: i32, turn: i32) -> i32 {
    let n = bay::hero(sort, x, z, foot, turn);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
    n
}

/// Whether this core makes landmarks as the world's cells (bay.rs `landmarks`): 0 leaves them out.
#[unsafe(no_mangle)]
pub extern "C" fn bay_landmarks(on: i32) {
    bay::landmarks(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// Whether this core's sectors hold the cells of street lamps, stop signs and poles (bay/furniture.rs, #1450): 0 in a
/// core that makes the drawn world, where the page draws their true shapes. What is solid always holds them.
#[unsafe(no_mangle)]
pub extern "C" fn bay_furniture_drawn(on: i32) {
    bay::furniture::set_drawn(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// The street lamps, stop signs and poles whose foot is in a square of columns `size` wide (#1450): how many, eight
/// numbers each at `bay_furniture_told` (bay/furniture.rs `tell`).
#[unsafe(no_mangle)]
pub extern "C" fn bay_furniture(x: i32, z: i32, size: i32) -> usize {
    bay::furniture::tell(x, z, size)
}

#[unsafe(no_mangle)]
pub extern "C" fn bay_furniture_told() -> *const i32 {
    bay::furniture::told()
}

/// Surveyed SF street trees (stems, crown lobes, and palm crowns) whose trunk base lies in
/// `[x, x + size) × [z, z + size)` cells (#2647): returns how many records are packed at
/// `bay_trees_told()` (`TREE_STRIDE = 12` `i32` words each).
#[unsafe(no_mangle)]
pub extern "C" fn bay_trees(x: i32, z: i32, size: i32) -> usize {
    bay::trees::tell(x, z, size)
}

/// Address of the packed `i32` tree-part records (`12` words per record) written by the last `bay_trees` call.
#[unsafe(no_mangle)]
pub extern "C" fn bay_trees_told() -> *const i32 {
    bay::trees::told()
}

/// Whether this drawn core leaves street-tree trunks, limbs and palm stems out of cells of 40 cm and finer because
/// the page draws stem meshes (#2647, Slice A6). Default `0`. Only the cores that make the drawn world set it: the
/// physics solver core keeps `0`, so a trunk still stops what runs into it (Contract S).
#[unsafe(no_mangle)]
pub extern "C" fn tree_trunks_drawn(on: u32) {
    bay::trees::set_trunks_drawn(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// Whether this drawn core suppresses city-wide `Proxy::SolverOnly` voxel ironwork (fire escapes,
/// stoop railings, brackets) within mesh reach because the page draws fitting meshes (#2647, Slice B6).
/// Default `0` (`false`) so visual voxels stay bit-identical until mesh drawing is enabled; the
/// physics solver core always leaves this `0` so collision cells remain intact (Contract S).
#[unsafe(no_mangle)]
pub extern "C" fn fittings_drawn(on: u32) {
    crate::fittings::set_drawn(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// Architectural fittings (awnings, fascia/blade signs, fire escapes, railings, brackets, plants) whose
/// anchor lies in `[x, x + size) × [z, z + size)` cells (#2647): returns how many records are packed at
/// `fittings_told()` (`FITTING_STRIDE = 16` `i32` words each) with UTF-8 sign text at `fittings_text()`.
#[unsafe(no_mangle)]
pub extern "C" fn fittings(x: i32, z: i32, size: i32) -> usize {
    crate::fittings::tell(x, z, size)
}

/// Address of the packed `i32` fitting records (`16` words per record) written by the last `fittings` call.
#[unsafe(no_mangle)]
pub extern "C" fn fittings_told() -> *const i32 {
    crate::fittings::told()
}

/// Address of the pooled UTF-8 sign text bytes referenced by words 10–11 of `fittings_told()`.
#[unsafe(no_mangle)]
pub extern "C" fn fittings_text() -> *const u8 {
    crate::fittings::text_ptr()
}

/// Byte length of the pooled UTF-8 sign text at `fittings_text()`.
#[unsafe(no_mangle)]
pub extern "C" fn fittings_text_len() -> usize {
    crate::fittings::text_len()
}

/// Enables/disables visual-collision lockstep for street furniture (#1613): poles/lamps/signs stay non-solid until
/// their L0 tile `(tx, tz)` is reported visually uploaded via `bay_furniture_tile_ready`.
#[unsafe(no_mangle)]
pub extern "C" fn bay_furniture_lockstep(on: i32, tile_size: i32) {
    bay::furniture::set_lockstep(on != 0, tile_size);
    INSTANCE.with_borrow_mut(|i| {
        i.finer_of = None;
        if let Some(b) = i.bodies.as_mut() {
            b.ground_came([-100_000_000, -100_000_000], [100_000_000, 100_000_000], None);
        }
    });
}

/// Marks L0 furniture tile `(tx, tz)` as visually uploaded (`ready != 0`) or unloaded (`ready == 0`) (#1613).
#[unsafe(no_mangle)]
pub extern "C" fn bay_furniture_tile_ready(tx: i32, tz: i32, ready: i32) {
    let (changed, x0, z0, size) = bay::furniture::set_tile_ready(tx, tz, ready != 0);
    if changed {
        INSTANCE.with_borrow_mut(|i| {
            i.finer_of = None;
            if let Some(b) = i.bodies.as_mut() {
                b.ground_came([x0 - 32, z0 - 32], [x0 + size + 32, z0 + size + 32], Some(10));
            }
        });
    }
}

/// Caps recycled spare packs to 1 (3 MiB) on lean phone maker workers (#1613).
#[unsafe(no_mangle)]
pub extern "C" fn bay_lean_recycle(on: i32) {
    bay::set_lean_recycle(on != 0);
}

/// Releases idle staging/spare buffers in a lean maker worker (#1613).
#[unsafe(no_mangle)]
pub extern "C" fn bay_trim_lean() {
    bay::trim_lean();
    INSTANCE.with_borrow_mut(|i| {
        i.edits.clear();
        i.edits.shrink_to_fit();
        i.finer_of = None;
    });
}

/// Whether this core fits clean parametric roofs (planes, parapets, rooftop boxes) on Bay tiles (bay.rs `roofs`, #1108).
/// Default on (`1`); set `0` to keep the legacy cleaned lidar roof scan for A/B checks.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roofs(on: i32) {
    bay::roofs(on != 0);
    INSTANCE.with_borrow_mut(|i| i.finer_of = None);
}

/// For a build on the full core. Verify every selected building on a
/// staged fine tile. Returns rows still unseen, or -1 for a mismatch.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_check_buildings() -> i32 {
    bay::check_building_tile()
}

/// Diagnostic: fitted roof kind for building `bldg_idx` in loaded pack `pack_idx` (#1108).
/// Returns `0=Scan`, `1=Flat`, `2=Shed`, `3=Gable`, `4=Hip`, or `-1` if out of bounds.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roof_kind(pack_idx: i32, bldg_idx: i32) -> i32 {
    bay::roof_kind(pack_idx, bldg_idx)
}

/// Bounds x0,z0,x1,z1 then gable eave,ridge,cx,cz,nx,nz,slope,offset,depth.
/// Heights and positions are absolute cells. NaN for absent or unsupported fields.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roof_section(pack_idx: usize, bldg_idx: usize, field: u32) -> f64 {
    bay::roof_section(pack_idx, bldg_idx, field)
}

/// Diagnostic: cells the parapet of a fitted flat roof rises (`0` = no ring, #1108), or `-1` for any other building.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roof_parapet(pack_idx: i32, bldg_idx: i32) -> i32 {
    bay::roof_parapet(pack_idx, bldg_idx)
}

/// Diagnostic: number of kept clean rooftop boxes in loaded pack `pack_idx` (#1108), or `-1` if out of bounds.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_roof_boxes(pack_idx: i32) -> i32 {
    bay::roof_boxes_count(pack_idx)
}

/// Maximum padded cell volume for bake-time `hero_faces` calls (64M cells: safely above City Hall's ~23.5M far-bake
/// block at step 4, while blocking the ~1.08B / 2.15 GiB `1025^3` allocation).
#[cfg(feature = "offline-tools")]
const MAX_HERO_FACE_CELLS: usize = 1 << 26;

/// The outside faces of a block of a streamed landmark (`LND1`, #423, #1505) in cells `step` wide, for its far model:
/// returns how many words, which are at `hero_faces_at`.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_faces(sort: u32, step: i32, u: i32, y: i32, w: i32, nu: i32, ny: i32, nw: i32) -> usize {
    if nu <= 0 || ny <= 0 || nw <= 0 || step <= 0 {
        return 0;
    }
    let gu = (nu.min(1023) as usize) + 2;
    let gy = (ny.min(1023) as usize) + 2;
    let gw = (nw.min(1023) as usize) + 2;
    let Some(cells) = gu.checked_mul(gy).and_then(|v| v.checked_mul(gw)) else {
        return 0;
    };
    if cells > MAX_HERO_FACE_CELLS {
        return 0;
    }
    landmarks::faces(sort, step, [u, y, w], [nu, ny, nw])
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_faces_at() -> *const u32 {
    landmarks::faces_at()
}

/// One number of the box a streamed landmark keeps within, in its own metres (`landmarks::reach`): 0 to 2 its low corner
/// (u, y, w), 3 to 5 its high. NaN where no landmark pack with `sort` is loaded.
#[unsafe(no_mangle)]
pub extern "C" fn hero_reach(sort: u32, which: usize) -> f32 {
    landmarks::reach(sort).and_then(|r| r.get(which).copied()).unwrap_or(f32::NAN)
}

/// One number of a streamed landmark's own light by night (`landmarks::night`). NaN where it has none.
#[unsafe(no_mangle)]
pub extern "C" fn hero_night(sort: u32, which: usize) -> f32 {
    landmarks::night(sort).and_then(|r| r.get(which).copied()).unwrap_or(f32::NAN)
}

/// Where the middle of a landmark's roadway is at `u`: 0 how far across it (`landmarks::line`), 1 how high, metres. 2 and
/// 3: from where to where along it that is told, whatever `u`. NaN where it has none.
#[unsafe(no_mangle)]
pub extern "C" fn hero_line(sort: u32, u: f32, which: usize) -> f32 {
    let two = if which < 2 { landmarks::line(sort, u) } else { landmarks::line_ends(sort) };
    two.and_then(|l| l.get(which % 2).copied()).filter(|_| which < 4).unwrap_or(f32::NAN)
}

/// Value `which` of the `i`th line painted on a landmark's roadway (`landmark_shapes::LandmarkShapes::mark`), NaN past the last.
#[unsafe(no_mangle)]
pub extern "C" fn hero_mark(sort: u32, i: usize, which: usize) -> f32 {
    landmarks::mark(sort, i).and_then(|m| m.get(which).copied()).unwrap_or(f32::NAN)
}

/// One number of how a landmark with a roadway is lit by night (`landmarks::light`, `page/march/span-light.ts` says which
/// is which). NaN past the last, and where it has none.
#[unsafe(no_mangle)]
pub extern "C" fn hero_light(sort: u32, which: usize) -> f32 {
    landmarks::light(sort, which).unwrap_or(f32::NAN)
}

/// Where the `i`th lamp of a landmark hangs that lights what is round it (`landmark_shapes::LandmarkShapes::lamp`), its own
/// metres: 0 to 2 for u, y, w, and 3 for whether there is a roof over it. NaN past the last.
#[unsafe(no_mangle)]
pub extern "C" fn hero_lamp(sort: u32, i: usize, which: usize) -> f32 {
    landmarks::lamp(sort, i).and_then(|l| l.get(which).copied()).unwrap_or(f32::NAN)
}

/// One number of the `i`th building that is made whole from rules (`houses`): 0 its landmark's number, 1 to 3 its foot in
/// the world (x, y, z: cells), 4 how its `u` is turned from east to south, 5 and 6 how
/// wide and deep its lot is (cells), 7 whether its street floor is let to the shops the city's directory has there (1) or it
/// brings its own (0). NaN past the last. Answered from the compact record without building the house.
#[unsafe(no_mangle)]
pub extern "C" fn whole_house(i: usize, which: usize) -> f64 {
    let all = || {
        let sort = landmarks::HOUSES.checked_add(u32::try_from(i).ok()?)?;
        let ([x, y, z, turn], [wide, deep]) = (crate::bay::stand(sort)?, landmarks::house_lot(sort)?);
        [f64::from(sort), x, y, z, turn, wide, deep, f64::from(u8::from(landmarks::house_let_out(sort)))].get(which).copied()
    };
    all().unwrap_or(f64::NAN)
}

/// Number of whole-building records currently registered (`houses`), without building any.
#[unsafe(no_mangle)]
pub extern "C" fn whole_house_count() -> usize {
    landmarks::house_count()
}

/// Deterministic 64-bit signature of all registered whole-building lots `(x, z, turn, width, depth, let_out)`,
/// unchanged when tuning or furnishings change on the same lots. Answered without building any house.
#[unsafe(no_mangle)]
pub extern "C" fn whole_house_lot_sig() -> u64 {
    landmarks::house_lot_sig()
}

/// Finds whole-building indices (`0..whole_house_count()`) whose reach overlaps `[x - radius, x + radius] × [z - radius, z + radius]`
/// (world cells) without building any house. Writes `u32` indices at `houses_near_ptr()` and returns the count.
#[unsafe(no_mangle)]
pub extern "C" fn houses_near(x: i32, z: i32, radius: i32) -> usize {
    bay::houses_near(x, z, radius)
}

/// Pointer to the `u32` house indices written by the last `houses_near` call.
#[unsafe(no_mangle)]
pub extern "C" fn houses_near_ptr() -> *const u32 {
    bay::houses_near_ptr()
}

/// One number of the `k`th shop front of the `i`th building made from rules (`landmarks::house_front`): 0 and 1 its middle in
/// the building's own plan, 2 and 3 which way it looks there, 4 how wide it is, 5 its floor over the foot, and
/// 6 to 8 the middle of the top line of its name's board (a fascia of its fittings; NaN: none), metres. NaN past the last.
/// May build the house on demand.
#[unsafe(no_mangle)]
pub extern "C" fn whole_house_front(i: usize, k: usize, which: usize) -> f64 {
    let Some(sort) = u32::try_from(i).ok().and_then(|n| landmarks::HOUSES.checked_add(n)) else {
        return f64::NAN;
    };
    landmarks::house_front(sort, k).and_then(|f| f.get(which).copied()).map_or(f64::NAN, f64::from)
}

/// Whether a streamed landmark pack owns `(u, w)` in its local frame, metres (`landmarks::owns`): 1, or 0.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_owns(sort: u32, u: f32, w: f32) -> i32 {
    landmarks::owns(sort, u, 0.0, w) as i32
}

/// Whether a streamed landmark pack owns surveyed tree returns at `(u, w)` (`MASK_ERASE_TREE_RETURN`).
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn hero_owns_tree(sort: u32, u: f32, w: f32) -> i32 {
    landmarks::erases_tree_return(sort, u, w) as i32
}

// ── VoxelWorldSource & streamed pack FFI (#1505) ────────────────────────────

/// Anchors the active Place's local `(0, 0, 0)` voxel origin against legacy geo-projected pack coordinates.
#[inline]
fn invalidate_world_caches() {
    INSTANCE.with_borrow_mut(|i| {
        i.finer_of = None;
        i.nav.reset();
        if let Some(b) = i.bodies.as_mut() {
            b.ground.forget_all();
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn world_set_origin(ox: i32, oy: i32, oz: i32) {
    world_source::set_origin(ox, oy, oz);
    invalidate_world_caches();
}

/// Returns the active Place origin offset in cells for axis `0=x, 1=y, 2=z` (0 for out-of-range axis).
#[unsafe(no_mangle)]
pub extern "C" fn world_origin_axis(axis: u32) -> i32 {
    let o = world_source::origin().origin_cells;
    match axis {
        0 => o[0],
        1 => o[1],
        2 => o[2],
        _ => 0,
    }
}

/// Returns the active `WorldSourceKind` (`0 = ProceduralTown`, `1 = Podium`, `2 = StreamedPacks`).
#[unsafe(no_mangle)]
pub extern "C" fn world_source_kind() -> u32 {
    world_source::active_kind() as u32
}

/// Returns capability bitflags advertised by the currently active `VoxelWorldSource` (`WorldSourceCaps`).
#[unsafe(no_mangle)]
pub extern "C" fn world_source_caps() -> u32 {
    world_source::active_caps().0
}

/// Loads an `LND1` streamed landmark pack or `LNDB` bundle staged in `bay_room`. Returns loaded count, or `-1`.
#[unsafe(no_mangle)]
pub extern "C" fn world_landmark_load() -> i32 {
    world_landmark_load_min_step(1)
}

/// Loads an `LND1` pack or `LNDB` bundle staged in `bay_room`, skipping voxel volumes finer than `min_step_dm`
/// (`65535` loads lightweight metadata stubs only: `reach`, `night`, `decks`, `shapes`; #2509).
#[unsafe(no_mangle)]
pub extern "C" fn world_landmark_load_min_step(min_step_dm: u32) -> i32 {
    let bytes = bay::take_staged_room();
    let step = min_step_dm.clamp(1, u32::from(u16::MAX)) as u16;
    let n = landmarks::load_min_step(&bytes, step);
    if n >= 0 {
        bay::landmark_changed();
        invalidate_world_caches();
    }
    n
}

/// Returns the finest `min_step_dm` loaded for landmark `id` (`1` = full, `65535` = stub only), or `-1` if absent.
#[unsafe(no_mangle)]
pub extern "C" fn world_landmark_min_step(id: u32) -> i32 {
    landmarks::loaded_min_step(id).map_or(-1, i32::from)
}

/// Drops heavy voxel volumes and overlay grids for landmark `id` while preserving its metadata stub (#2509).
#[unsafe(no_mangle)]
pub extern "C" fn world_landmark_evict(id: u32) -> i32 {
    let n = landmarks::evict_volumes(id);
    if n > 0 {
        bay::landmark_changed();
        invalidate_world_caches();
    }
    n
}

/// Drops one streamed landmark pack by ID. Returns 1 if removed, 0 if absent.
#[unsafe(no_mangle)]
pub extern "C" fn world_landmark_drop(id: u32) -> i32 {
    let n = landmarks::drop_pack(id);
    if n > 0 {
        bay::landmark_changed();
        invalidate_world_caches();
    }
    n
}

/// Returns how many streamed `LND1` landmark packs are currently registered.
#[unsafe(no_mangle)]
pub extern "C" fn world_landmark_count() -> usize {
    landmarks::count()
}

/// Loads a `TUN1` streamed twin-bore tunnel pack staged in `bay_room`. Returns tunnel count, or `-1`.
#[unsafe(no_mangle)]
pub extern "C" fn world_tunnel_load() -> i32 {
    let n = bay::load_tunnels();
    if n >= 0 {
        invalidate_world_caches();
    }
    n
}

/// Returns how many streamed `TUN1` tunnels are currently loaded.
#[unsafe(no_mangle)]
pub extern "C" fn world_tunnel_count() -> usize {
    bay::tunnels_count()
}

/// Whole-building placements update resident tiles. Reviewed vacancies still apply at tile ingest.
/// Loads a `WRL1` streamed place rules / palette / facade-override pack staged in `bay_room`. Returns override count, or `-1`.
#[unsafe(no_mangle)]
pub extern "C" fn world_rules_load() -> i32 {
    let n = bay::load_rules();
    if n >= 0 {
        invalidate_world_caches();
    }
    n
}

/// Switches this instance into or out of pure Studio Podium mode (#630): an infinite flat studio floor at
/// `y = 255` with a flush circular turntable at `(0, 0)` and zero buildings, roads, trees, or poles.
#[unsafe(no_mangle)]
pub extern "C" fn world_podium(on: u32) {
    let want = on != 0;
    if podium::on() == want {
        return;
    }
    podium::set(want);
    INSTANCE.with_borrow_mut(|i| {
        i.finer_of = None;
        i.bodies = None;
        i.out_pending = false;
        reset_world_rubble_stamp(i);
        i.nav.reset();
    });
}

/// Generated-town shop nearest the requested column, or null in the Bay, on the podium, or outside a town block.
#[unsafe(no_mangle)]
pub extern "C" fn town_shop_front(x: i32, z: i32, shop: u32) -> *const i32 {
    if podium::on() || bay::on() || shop >= 5 || x.unsigned_abs() > 10_000_000 || z.unsigned_abs() > 10_000_000 {
        return std::ptr::null();
    }
    let Some(front) = city::shop_front(x, z, shop) else { return std::ptr::null() };
    INSTANCE.with_borrow_mut(|i| { i.out = front; i.out.as_ptr() })
}

/// How high the ground is at a column of the finest cells.
#[unsafe(no_mangle)]
pub extern "C" fn ground_at(x: i32, z: i32) -> i32 {
    city::ground(x, z)
}

/// Ground floor of a physical room for the fall detector. Reports no room
/// outside the footprint or on a retaining wall, even on the same hillside.
#[unsafe(no_mangle)]
pub extern "C" fn bay_room_floor(x: i32, z: i32) -> i32 {
    if !crate::bay::on() || crate::podium::on() {
        return i32::MIN;
    }
    let o = crate::world_source::origin();
    let [px, _, pz] = o.local_to_pack(x, 0, z);
    crate::bay::room_floor(px, pz).map_or(i32::MIN, |y| y.saturating_sub(o.origin_cells[1]))
}

/// Where someone on foot stands at a column by the town's rule (city::footing): the height of their feet.
#[unsafe(no_mangle)]
pub extern "C" fn feet_at(x: i32, z: i32) -> i32 {
    city::footing(x, z).0
}

/// Where someone set down on a column from over it stands (`bay::roof_footing`): `feet_at`, but on top of a house made
/// whole that covers it. May build the house on demand: for an arrival or a thing that settles, not for a street of people.
#[unsafe(no_mangle)]
pub extern "C" fn roof_at(x: i32, z: i32) -> i32 {
    if podium::on() || !bay::on() {
        return city::footing(x, z).0;
    }
    let o = crate::world_source::origin();
    let [px, _, pz] = o.local_to_pack(x, 0, z);
    bay::roof_footing(px, pz).saturating_sub(o.origin_cells[1])
}

/// Where the ground's surface is at a column of the Bay, in quarter cells (2.5 cm): what a wheel meets on a graded road
/// (bay.rs `surface4`). On the podium or in the town, the top of its top cell.
#[unsafe(no_mangle)]
pub extern "C" fn surface4_at(x: i32, z: i32) -> i32 {
    use crate::world_source::{StreamedPackSource, VoxelWorldSource};
    if podium::on() {
        (podium::FLOOR_Y + 1) * 4
    } else if bay::on() {
        StreamedPackSource.surface4(x, z)
    } else {
        city::footing(x, z).0 * 4
    }
}

/// What is under someone on foot at a column by the town's rule: the sort of block (0 open country, 1 shore, 2 park,
/// 3 homes, 4 towers, 5 yard), and 8 more if it is paving.
#[unsafe(no_mangle)]
pub extern "C" fn paving_at(x: i32, z: i32) -> i32 {
    let (_, paved, sort) = city::footing(x, z);
    sort + if paved { 8 } else { 0 }
}

/// What stands on one column of the Bay for the street-mound check (bay.rs `street_probe`, #1115): eight numbers
/// (raw class, drawn class, ground cell, what stands, its top, trunk here, surveyed trunk near, ground kind), or null
/// off the Bay.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_street_probe(x: i32, z: i32) -> *const i32 {
    if !bay::on() {
        return std::ptr::null();
    }
    let v = bay::street_probe(x, z);
    STREET_PROBE.with_borrow_mut(|o| { *o = v; o.as_ptr() })
}

#[cfg(feature = "offline-tools")]
thread_local! {
    static STREET_PROBE: std::cell::RefCell<[i32; 8]> = const { std::cell::RefCell::new([0; 8]) };
}

/// What the ground's top is made of at a column by the land's own rule, before anything was done to it: its kind.
/// A question of the rule alone, so it costs what `ground_at` does and makes no sector (`world_kind` makes one).
#[unsafe(no_mangle)]
pub extern "C" fn top_at(x: i32, z: i32) -> u32 {
    city::top(x, z) as u32
}

/// Bench of the Bay's single-cell answers in the built core (#1924, `test/bay-columns.mjs`): asks `bay::solid_single`
/// of a square of cells `half` cells round `(x0, z0)` every `step` cells, `y0..y1` every `ystep`, as a body's points
/// ask them. A new Bay generation first when `fresh` is not 0, so nothing kept answers. Returns the Bay columns worked
/// out, and in the high 32 bits how many of the cells were solid.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn bay_probe_solid(x0: i32, z0: i32, half: i32, step: i32, y0: i32, y1: i32, ystep: i32, fresh: i32) -> u64 {
    if fresh != 0 {
        bay::bump_public_gen();
    }
    let (step, ystep) = (step.max(1) as usize, ystep.max(1) as usize);
    let built = crate::bodies::stats::column_builds();
    let mut solid = 0u32;
    for x in (x0 - half..x0 + half).step_by(step) {
        for z in (z0 - half..z0 + half).step_by(step) {
            for y in (y0..y1).step_by(ystep) {
                solid += u32::from(bay::solid_single(x, y, z));
            }
        }
    }
    u64::from(crate::bodies::stats::column_builds().wrapping_sub(built)) | u64::from(solid) << 32
}
