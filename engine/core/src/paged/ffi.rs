//! The maker and the per-World receiver run in separate Wasm instances. Neither
//! shares storage or passes a pointer to another instance.
use super::{Error, Key, Publication, Store, Upload, codec};
use crate::ffi::instance;
use std::cell::Cell;
thread_local! {
    // Taken out while in use and put back after, so neither holds a borrow. A call that
    // finds one taken (another is using it, or trapped there) sees no packet or no store.
    static PACKET: Cell<Vec<u32>> = const { Cell::new(Vec::new()) };
    static PAGES: Cell<Option<Box<Store>>> = const { Cell::new(None) };
}

pub(super) fn with_packet<T>(f: impl FnOnce(&mut Vec<u32>) -> T) -> T {
    let mut packet = PACKET.take();
    let out = f(&mut packet);
    PACKET.set(packet);
    out
}

fn access<T>(fallback: T, f: impl FnOnce(&mut Store) -> T) -> T {
    let Some(mut store) = PAGES.take() else { return fallback };
    let out = f(&mut store);
    PAGES.set(Some(store));
    out
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_open(words: usize) -> u32 {
    if !(super::surface::PALETTE_WORDS..=1 << 28).contains(&words) {
        return 0;
    }
    PAGES.set(Some(Box::new(Store::new(words))));
    1
}

/// Avoid deriving levels the renderer does not draw on this device.
#[unsafe(no_mangle)]
pub extern "C" fn paged_levels(count: u32) {
    access((), |s| s.filter_to = count.saturating_sub(1).min(5));
}

/// Cook a local snapshot. The packet holds zero words for air, one kind for
/// a solid, otherwise BMD2. A negative count must never be installed as air.
#[unsafe(no_mangle)]
pub extern "C" fn paged_make_sector(x: i32, y: i32, z: i32, level: u32, fine: u32) -> i32 {
    with_packet(|packet| {
        packet.clear();
        let lod = level.saturating_sub(fine);
        let finer = fine.saturating_sub(level);
        // Reject impossible grids before shifting or computing world coordinates.
        if level >= 16 || fine > 6 || [x, y, z].iter().any(|v| v.unsigned_abs() >= 1 << (23 - lod)) {
            return -1;
        }
        instance(-1, |i| {
            let key = Key { x, y, z, level };
            let result = if finer != 0 {
                crate::ffi::fill_finer(i, x, y, z, finer);
                super::direct::encode(key, &i.finer, None, packet)
            } else if let Some(k) = crate::ffi::fill_sector(i, x, y, z, lod) {
                packet.push(k.into());
                Ok(())
            } else {
                super::direct::encode(key, &i.scratch.cells, Some(&i.scratch), packet)
            };
            if result.is_err() {
                packet.clear();
                return -1;
            }
            packet.len() as i32
        })
    })
}

/// Intermediate storage retained by either maker, in words. The benchmark
/// uses separate instances so the inactive writer always contributes zero.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn paged_maker_scratch_words() -> usize {
    instance(0, |i| i.tree.capacity() + super::direct::scratch_words())
}

/// Tree adapter for offline callers and bounded edit fixtures. `hi`
/// is exclusive. All-zero bounds mean an unedited snapshot.
#[unsafe(no_mangle)]
pub extern "C" fn paged_encode(
    x: i32,
    y: i32,
    z: i32,
    level: u32,
    n: usize,
    snapshot: u32,
    x0: i32,
    y0: i32,
    z0: i32,
    x1: i32,
    y1: i32,
    z1: i32,
) -> usize {
    with_packet(|packet| {
        instance(0, |i| {
            if n != i.tree.len() || level >= 16 || snapshot > 1 {
                return 0;
            }
            let b = [x0, y0, z0, x1, y1, z1];
            let bounds = if b == [0; 6] && snapshot == 1 {
                None
            } else {
                if (0..3).any(|a| b[a] < 0 || b[a] >= b[a + 3] || b[a + 3] > 64) {
                    return 0;
                }
                Some(b)
            };
            codec::encode_sector(Key { x, y, z, level }, &i.tree, bounds, snapshot != 0, packet).map_or(0, |_| packet.len())
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_packet() -> *const u32 {
    with_packet(|p| p.as_ptr())
}

/// Encodes one 4³ brick of arbitrary authored 32-bit `SurfaceAttr` words staged in `paged_room(64)`
/// into a sequenced BMD2 packet in `paged_packet()` (#1767). Preserves full RGB565/PBR without
/// collapsing through the 8-bit palette swatch.
#[unsafe(no_mangle)]
pub extern "C" fn paged_encode_brick_attrs(
    x: i32,
    y: i32,
    z: i32,
    level: u32,
    brick_id: u32,
    snapshot: u32,
) -> usize {
    if level >= 16 || brick_id >= 4096 || snapshot > 1 {
        return 0;
    }
    with_packet(|packet| {
        if packet.len() != 64 {
            return 0;
        }
        let mut attrs = [0u32; 64];
        attrs.copy_from_slice(packet);
        packet.clear();
        packet.extend_from_slice(&[
            codec::MAGIC,
            codec::VERSION,
            0,
            0,
            1,
            x as u32,
            y as u32,
            z as u32,
            level,
            if snapshot != 0 { crate::tree::UNIFORM } else { 0 },
            1,
        ]);
        codec::encode_brick_attrs(brick_id as usize, &attrs, packet);
        packet.len()
    })
}

/// A different wire version or palette requires a matching page and shaders.
#[unsafe(no_mangle)]
pub extern "C" fn paged_signature() -> u32 {
    crate::tree::hash_words(super::surface::palette()) ^ codec::VERSION
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_snapshot(x: i32, y: i32, z: i32, level: u32) -> usize {
    access(0, |s| {
        let key = Key { x, y, z, level };
        let Some(resident) = s.active.get(&key) else { return 0 };
        with_packet(|p| resident.sector.snapshot(&s.arena, key, p).map_or(0, |_| p.len()))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_room(words: usize) -> *mut u32 {
    with_packet(|p| {
        p.clear();
        if words > 4 * 1024 * 1024 {
            // An empty local packet means air. Leave an invalid header so a
            // failed reservation can never be mistaken for a successful clear.
            p.extend([0, 0]);
            return std::ptr::null_mut();
        }
        p.resize(words, 0);
        p.as_mut_ptr()
    })
}

/// External BMD2 is always sequenced. Only the local worker path below can
/// seal a single, still-awaited answer that has no revision yet.
#[unsafe(no_mangle)]
pub extern "C" fn paged_apply_bmd2() -> i32 {
    access(Error::Invalid as i32, |s| with_packet(|p| s.apply(p).map_or_else(|e| e as i32, |_| s.publications.len() as i32)))
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_install(x: i32, y: i32, z: i32, level: u32, limit_words: usize, provisional: u32) -> i32 {
    access(Error::Invalid as i32, |s| {
        with_packet(|p| {
            if p.len() <= 1 {
                // The unedited air/earth fast paths of worker.ts.
                let k = p.first().copied().unwrap_or(0);
                if let Err(e) = codec::encode_sector(Key { x, y, z, level }, &[k], None, true, p) {
                    return e as i32;
                }
            }
            if p.get(2..9) != Some(&[0, 0, 1, x as u32, y as u32, z as u32, level]) {
                return Error::Invalid as i32;
            }
            p[2] = s.revision.saturating_add(1);
            p[3] = s.ack;
            s.arena.staging_limit = limit_words;
            let result = s.apply_changes(p, Default::default(), provisional != 0);
            s.arena.staging_limit = 0;
            result.map_or_else(|e| e as i32, |_| s.publications.len() as i32)
        })
    })
}

/// Consume exactly one ordered intent from edits_room. The worker sends
/// only dirty ranges and publications to the page, never this arena.
#[unsafe(no_mangle)]
pub extern "C" fn paged_edit(intent: u32, group: u32) -> i32 {
    access(Error::Invalid as i32, |s| {
        instance(Error::Invalid as i32, |i| {
            with_packet(|packet| {
                s.mutate(intent, group, &mut i.scratch, &i.edits, packet).map_or_else(|e| e as i32, |_| s.publications.len() as i32)
            })
        })
    })
}

/// Atomically batch-stamps drained settled Dynamic SBV rubble (from `bodies_rubble_stamp_drain`,
/// or `edits_room` if no staged rubble batch is present) into static paged bricks, advancing
/// `world_rev` and `acked_intent_id = intent` and writing the BMD2 delta packet to `paged_packet()`.
/// Reconciles staged runs against live `Ground` before mutation, preserves the batch on error, and
/// partitions batches exceeding BMD2's 256-sector transaction cap across intents (#1777).
#[unsafe(no_mangle)]
pub extern "C" fn paged_stamp_rubble(intent: u32) -> i32 {
    access(Error::Invalid as i32, |s| {
        instance(Error::Invalid as i32, |i| {
            with_packet(|packet| {
                if i.rubble_stamp_epoch != i.world_epoch {
                    i.rubble_stamp_runs.clear();
                    i.rubble_stamp_words.clear();
                    i.rubble_stamp_batch_id = 0;
                    i.rubble_stamp_batch_len = 0;
                    i.rubble_stamp_epoch = i.world_epoch;
                }
                if !i.rubble_stamp_runs.is_empty() {
                    let reconciled = if let Some(b) = i.bodies.as_mut() {
                        crate::bodies::Bodies::reconcile_rubble_runs(&mut b.ground, &i.rubble_stamp_runs)
                    } else {
                        i.rubble_stamp_runs.clone()
                    };
                    let (batch, remaining) =
                        crate::bodies::Bodies::partition_runs_by_sector_limit(reconciled, 256);
                    let res = if batch.is_empty() {
                        s.stamp_rubble_batch(intent, &[], &mut i.scratch, packet)
                            .map_or_else(|e| e as i32, |_| 0)
                    } else {
                        let batch_words = crate::bodies::Bodies::encode_runs_words(&batch);
                        s.mutate(intent, 0, &mut i.scratch, &batch_words, packet)
                            .map_or_else(|e| e as i32, |_| s.publications.len() as i32)
                    };
                    if res >= 0 {
                        i.rubble_stamp_runs = remaining;
                        i.rubble_stamp_batch_id = 0;
                        i.rubble_stamp_batch_len = 0;
                        i.rubble_stamp_words =
                            crate::bodies::Bodies::encode_runs_words(&i.rubble_stamp_runs);
                    }
                    res
                } else if i.edits.is_empty() {
                    s.stamp_rubble_batch(intent, &[], &mut i.scratch, packet)
                        .map_or_else(|e| e as i32, |_| 0)
                } else {
                    s.mutate(intent, 0, &mut i.scratch, &i.edits, packet)
                        .map_or_else(|e| e as i32, |_| s.publications.len() as i32)
                }
            })
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_retire(intent: u32, group: u32) -> i32 {
    access(Error::Invalid as i32, |s| {
        with_packet(|packet| s.retire(intent, group, packet).map_or_else(|e| e as i32, |_| s.publications.len() as i32))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_kind(x: i32, y: i32, z: i32) -> u32 {
    access(0, |s| s.kind(x, y, z) as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_solid_box(ox: i32, oy: i32, oz: i32, step: i32, side: u32) -> *const u8 {
    if step <= 0 || !(1..=64).contains(&side) {
        return std::ptr::null();
    }
    access(std::ptr::null(), |s| {
        instance(std::ptr::null(), |i| {
            let n = side as usize;
            i.solid_box.resize(n * n * n, 0);
            let at = |o: i32, t: usize| o.wrapping_add(step.wrapping_mul(t as i32));
            for z in 0..n {
                for x in 0..n {
                    for y in 0..n {
                        let k = s.kind(at(ox, x), at(oy, y), at(oz, z));
                        i.solid_box[x + n * (z + n * y)] = u8::from(k != 0);
                    }
                }
            }
            i.solid_box.as_ptr()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_drop(x: i32, y: i32, z: i32, level: u32) -> u32 {
    if level >= 16 {
        return 0;
    }
    access(0, |s| s.remove(Key { x, y, z, level }) as u32)
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_invalidate() {
    access((), Store::invalidate_sources);
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_stale(x: i32, y: i32, z: i32, level: u32) {
    if level <= 5 {
        access((), |s| s.invalidate_sector(Key { x, y, z, level }));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_advance(budget: usize) -> i32 {
    access(Error::Invalid as i32, |s| s.advance(budget).map_or_else(|e| e as i32, |_| s.publications.len() as i32))
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_changes() -> *const Publication {
    access(std::ptr::null(), |s| s.publications.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_flush() -> usize {
    access(0, |s| s.flush().len())
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_uploads() -> *const Upload {
    access(std::ptr::null(), |s| s.arena.uploads.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_stat(i: u32) -> usize {
    access(0, |s| match i {
        0 => s.arena.committed(),
        1 => s.arena.used,
        2 => s.arena.hits,
        3 => s.pending.len(),
        4 => s.revision as usize,
        5 => s.ack as usize,
        6 => s.active.len(),
        7..=11 => s.derived[(i - 6) as usize],
        12..=17 => s.arena.by_role[(i - 12) as usize],
        18 => s.arena.staged_words,
        19 => s.overlay.bricks,
        20 => s.overlay.delta_words,
        21 => s.overlay.writes,
        22 => s.damage.len(),
        _ => 0,
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_rubble_tile(x: i32, z: i32, from: i32) -> *const f32 {
    if [x, z, from].iter().any(|v| v.unsigned_abs() > i32::MAX as u32 - 1024) {
        return std::ptr::null();
    }
    let ptr = crate::rubble_tile(x, z, 4, 64, from, 96, 64);
    if ptr.is_null() {
        return ptr;
    }
    access(std::ptr::null(), |s| {
        instance(std::ptr::null(), |i| {
            s.patch_floor(x, z, from, &mut i.rubble_heights);
            ptr
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_damage() -> *const u32 {
    access(std::ptr::null(), |s| s.damage.as_ptr())
}

/// Apply a confirmed delta to synchronous page queries. No paged_open or
/// second arena is required. An empty packet ends this read epoch.
#[unsafe(no_mangle)]
pub extern "C" fn paged_confirm(damage_words: usize) -> i32 {
    with_packet(|data| {
        instance(Error::Invalid as i32, |i| {
            if damage_words > 0 && damage_words >= data.len() {
                return Error::Invalid as i32;
            }
            let (packet, damage) = data.split_at(data.len() - damage_words);
            crate::ffi::moving(i).ground.confirm(packet, damage).map_or_else(|e| e as i32, |_| 1)
        })
    })
}

/// Register one speculative resident-L0 predicted blast on the local query/physics `Bodies`
/// instance so high-speed movement into a predicted opening does not snag before authority lands.
/// Returns `1` on acceptance, `0` on invalid radius, non-monotonic intent, or ring overflow.
#[unsafe(no_mangle)]
pub extern "C" fn paged_predict_blast(intent: u32, cx: i32, cy: i32, cz: i32, radius: i32) -> u32 {
    instance(0, |i| {
        u32::from(crate::ffi::moving(i).predict_blast(intent, [cx, cy, cz], radius))
    })
}

/// Acknowledge predicted blasts through `acked_intent` once authoritative edits are applied.
#[unsafe(no_mangle)]
pub extern "C" fn paged_predict_ack(acked_intent: u32) {
    instance((), |i| {
        if let Some(b) = i.bodies.as_mut() {
            b.ack_predicted_blasts(acked_intent);
        }
    });
}

/// Roll back a rejected predicted blast (`intent`, or `0` to clear all) and safely rescue any
/// living body overlapping restored solid voxels. Returns the count of rescued bodies.
#[unsafe(no_mangle)]
pub extern "C" fn paged_predict_rollback(intent: u32) -> u32 {
    instance(0, |i| {
        i.bodies.as_mut().map_or(0, |b| b.rollback_predicted_blast(intent))
    })
}

/// Test-only FFI parity hook: evaluates `scratch::blast_brick_mask_i32` for the `4³` brick at
/// `(bx, by, bz)` (world L0 origin, multiples of 4) using the 64 material bytes placed in
/// `paged_room(16)`. Writes `[carved_lo, carved_hi]` to `paged_packet()[0..2]` and returns `1`.
#[cfg(feature = "test-ffi")]
#[unsafe(no_mangle)]
pub extern "C" fn paged_blast_brick_mask(
    bx: i32,
    by: i32,
    bz: i32,
    cx: i32,
    cy: i32,
    cz: i32,
    radius: i32,
    occ_lo: u32,
    occ_hi: u32,
) -> u32 {
    with_packet(|p| {
        if p.len() < 16 {
            return 0;
        }
        let mut mats = [0u8; 64];
        for (i, &w) in p[..16].iter().enumerate() {
            let bytes = w.to_le_bytes();
            mats[i * 4..i * 4 + 4].copy_from_slice(&bytes);
        }
        let occ = u64::from(occ_lo) | (u64::from(occ_hi) << 32);
        let centre = [cx, cy, cz];
        let seed = crate::scratch::lumps(&centre);
        let carved = crate::scratch::blast_brick_mask_i32([bx, by, bz], occ, &mats, centre, radius, seed);
        p.clear();
        p.push(carved as u32);
        p.push((carved >> 32) as u32);
        1
    })
}
