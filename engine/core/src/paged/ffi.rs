//! The maker and the per-World receiver run in separate Wasm instances. Neither
//! shares storage or passes a pointer to another instance.
use super::{Error, Key, Publication, Store, Upload, codec};
use std::cell::RefCell;
thread_local! {
    static PACKET: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
    static PAGES: RefCell<Option<Store>> = const { RefCell::new(None) };
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_open(words: usize) -> u32 {
    if !(super::surface::PALETTE_WORDS..=1 << 28).contains(&words) {
        return 0;
    }
    PAGES.with_borrow_mut(|s| *s = Some(Store::new(words)));
    1
}

/// Encode the worker's last tree without passing its cells through JS. `hi`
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
    PACKET.with_borrow_mut(|packet| {
        crate::ffi::INSTANCE.with_borrow(|i| {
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
            codec::encode_sector(Key { x, y, z, level }, &i.tree, bounds, snapshot != 0, packet);
            packet.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_packet() -> *const u32 {
    PACKET.with_borrow(|p| p.as_ptr())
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
        PACKET.with_borrow_mut(|p| {
            resident.sector.snapshot(&s.arena, key, p);
            p.len()
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_room(words: usize) -> *mut u32 {
    PACKET.with_borrow_mut(|p| {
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

fn access<T>(fallback: T, f: impl FnOnce(&mut Store) -> T) -> T {
    PAGES.with_borrow_mut(|s| s.as_mut().map_or(fallback, f))
}

/// External BMD2 is always sequenced. Only the local worker path below can
/// seal a single, still-awaited answer that has no revision yet.
#[unsafe(no_mangle)]
pub extern "C" fn paged_apply_bmd2() -> i32 {
    access(Error::Invalid as i32, |s| {
        PACKET.with_borrow(|p| s.apply(p).map_or_else(|e| e as i32, |_| s.publications.len() as i32))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn paged_install(x: i32, y: i32, z: i32, level: u32, limit_words: usize) -> i32 {
    access(Error::Invalid as i32, |s| {
        PACKET.with_borrow_mut(|p| {
            if p.len() <= 1 {
                // The unedited air/earth fast paths of worker.ts.
                let k = p.first().copied().unwrap_or(0);
                codec::encode_sector(Key { x, y, z, level }, &[k], None, true, p);
            }
            if p.get(2..9) != Some(&[0, 0, 1, x as u32, y as u32, z as u32, level]) {
                return Error::Invalid as i32;
            }
            p[2] = s.revision.saturating_add(1);
            p[3] = s.ack;
            s.arena.staging_limit = limit_words;
            let result = s.apply(p);
            s.arena.staging_limit = 0;
            result.map_or_else(|e| e as i32, |_| s.publications.len() as i32)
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
        _ => 0,
    })
}
