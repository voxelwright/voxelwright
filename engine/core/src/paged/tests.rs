use super::*;
use crate::{
    Edit,
    kinds::{CHARGED, FINE, POLISHED, RUBBLE},
    scratch::Run,
    tree::{self, CELLS, at},
};
use codec::{brick_id, encode_sector, lane};

fn snapshot(k: Key, cells: &[Kind]) -> Vec<u32> {
    let mut tree = vec![];
    if let tree::Whole::Uniform(v) = tree::encode(cells, &mut tree) {
        tree.push(v.into());
    }
    let mut p = Vec::new();
    encode_sector(k, &tree, None, true, &mut p).unwrap();
    p
}

fn apply(s: &mut Store, mut p: Vec<u32>) {
    p[2] = s.revision + 1;
    p[3] = s.ack;
    s.apply(&p).unwrap();
}

fn seed(s: &mut Store, k: Key, v: Kind) {
    let mut p = vec![];
    encode_sector(k, &[v.into()], None, true, &mut p).unwrap();
    apply(s, p);
}

fn delta(k: Key, id: usize, i: usize, v: Kind) -> Vec<u32> {
    let mut p = vec![MAGIC, VERSION, 0, 0, 1, k.x as u32, k.y as u32, k.z as u32, k.level, 0, 1];
    let mut cells = [0; 64];
    cells[i] = v;
    codec::encode_brick(id, &cells, &[0; 64], &[], &mut p).unwrap();
    p
}

fn get(s: &Store, k: Key, p: [usize; 3]) -> Kind {
    s.active[&k].sector.cell(&s.arena, brick_id(p.map(|v| v / 4)), lane(p))
}

fn record(s: &Store, k: Key, id: usize) -> &[u32] {
    s.arena.read(s.active[&k].sector.address(&s.arena, id))
}

#[test]
fn streamed_cells_match_and_sparse_fine_refs_are_relocated() {
    let key = Key::default();
    let mut cells = vec![0; CELLS];
    for y in 0..64 {
        for z in 0..64 {
            for x in 0..64 {
                let i = at(x, y, z);
                let material = (1 + (i % 15)) as Kind;
                let color = ((i * 173 + y * 7 + z) & 255) as Kind;
                cells[i] = match (x / 4, y / 4) {
                    (0..=3, 0..=3) if z < 16 => 0x5503, // uniform mid
                    (_, 6) => 0,
                    (_, 7) => 0x1107,
                    _ if (i + y + z) % 5 == 0 => 0,
                    _ => material | (color << 8) | ((i as Kind & 7) << 4 & !FINE),
                };
            }
        }
    }
    let mut bank = std::collections::HashMap::new();
    let mut detail = [[0; 512]; 2];
    detail[0][0..64].fill(0x550b);
    detail[0][510] = 0x1103;
    detail[1].fill(0x220c);
    for i in 0..2 {
        cells[at(63 - i, 63, 63)] = FINE | CHARGED | POLISHED | 0xfe0b;
        bank.insert(at(63 - i, 63, 63) as u32, i as u32);
    }
    let mut tree = Vec::new();
    tree::encode_fine(&cells, &bank, &detail, &mut tree);
    let mut packet = vec![];
    encode_sector(key, &tree, None, true, &mut packet).unwrap();
    let mut s = Store::new(2 << 20);
    apply(&mut s, packet);
    for (i, &k) in cells.iter().enumerate() {
        assert_eq!(get(&s, key, [i % 64, i >> 12, (i >> 6) & 63]), k, "cell {i}");
    }
    let last = record(&s, key, 4095);
    assert_eq!(last[3] & (codec::HAS_FINE | codec::TRANSLUCENT), codec::HAS_FINE | codec::TRANSLUCENT);
    let side = s.arena.read((last[5] & 0x03ff_ffff) << 2);
    let last_side = side[1 + codec::mask(side).count_ones() as usize];
    assert_ne!(last_side & codec::EIGHT, 0);
    let block = s.arena.read(last_side & codec::OFFSET);
    assert_eq!((block[0], block[15]), (u32::MAX, 1 << 30));
    assert_eq!(record(&s, key, 0)[5] >> 26, 63);
    assert_eq!(record(&s, key, 0)[5] & 0x03ff_ffff, 0);
    let mut reload = Vec::new();
    s.active[&key].sector.snapshot(&s.arena, key, &mut reload).unwrap();
    let mut next = Store::new(2 << 20);
    apply(&mut next, reload.clone());
    let mut roundtrip = Vec::new();
    next.active[&key].sector.snapshot(&next.arena, key, &mut roundtrip).unwrap();
    assert_eq!(reload, roundtrip);
    for (i, &k) in cells.iter().enumerate() {
        assert_eq!(get(&next, key, [i % 64, i >> 12, (i >> 6) & 63]), k);
    }
    s.remove(key);
    assert_eq!(s.arena.used, 0);
    assert_eq!(s.arena.committed(), surface::PALETTE_WORDS);
}

#[test]
fn shared_attr_copy_on_write_paint_rubble_clear_and_reuse() {
    let a = Key::default();
    let b = Key { x: 1, ..a };
    let mut cells = vec![0; CELLS];
    cells[0] = 0xa503;
    cells[1] = 0x1207;
    let mut s = Store::new(1 << 20);
    apply(&mut s, snapshot(a, &cells));
    apply(&mut s, snapshot(b, &cells));
    let shared = record(&s, a, 0)[2];
    assert_ne!(shared, 0);
    assert_eq!(shared, record(&s, b, 0)[2]);
    let used = s.arena.used;
    for _ in 0..32 {
        cells[1] = 0x0e08 | RUBBLE | CHARGED;
        let mut tree = Vec::new();
        tree::encode(&cells, &mut tree);
        let mut patch = vec![];
        encode_sector(a, &tree, Some([1, 0, 0, 2, 1, 1]), false, &mut patch).unwrap();
        assert_eq!(patch[10], 1);
        apply(&mut s, patch);
        assert_ne!(shared, record(&s, a, 0)[2]);
        assert_eq!(get(&s, b, [1, 0, 0]), 0x1207);
        assert_eq!(get(&s, a, [1, 0, 0]), cells[1]);
        apply(&mut s, delta(a, 0, 0, 0));
        assert_eq!(s.active[&a].sector.high, 0);
        cells[1] = 0x1207;
        apply(&mut s, snapshot(a, &cells));
        assert_eq!(s.arena.used, used);
    }
    s.remove(b);
    s.remove(a);
    assert_eq!(s.arena.used, 0);
}

#[test]
fn atomic_cross_sector_and_sequence_rejection() {
    let mut s = Store::new(1 << 20);
    let a = Key { x: -1, ..Key::default() };
    let b = Key::default();
    seed(&mut s, a, 0);
    seed(&mut s, b, 0);
    let mut p = delta(a, 4095, 63, 0xf20b);
    p[2..5].copy_from_slice(&[3, 7, 2]);
    p.extend_from_slice(&delta(b, 0, 0, 0xff0b | CHARGED)[5..]);
    for len in 0..p.len() {
        assert_eq!(s.apply(&p[..len]), Err(Error::Invalid));
        assert_eq!((s.revision, s.ack, s.arena.used), (2, 0, 0));
    }
    let mut bad = p.clone();
    bad[1] = 1;
    assert_eq!(s.apply(&bad), Err(Error::Invalid));
    let mut trailing = p.clone();
    trailing.push(0);
    assert_eq!(s.apply(&trailing), Err(Error::Invalid));
    assert_eq!(s.arena.used, 0);
    s.apply(&p).unwrap();
    assert_eq!(s.publications.len(), 2);
    let last = record(&s, a, 4095);
    assert_eq!(last[5] >> 26, 0b10_10_10);
    assert_eq!((last[3] >> 16) & 4095, 4095);
    assert_eq!(get(&s, a, [63; 3]), 0xf20b);
    assert_eq!(get(&s, b, [0; 3]), 0xff0b | CHARGED);
    assert_eq!(s.apply(&p), Err(Error::Stale));
    p[2] = 5;
    assert_eq!(s.apply(&p), Err(Error::Resync));
    p[2..4].copy_from_slice(&[4, 6]);
    assert_eq!(s.apply(&p), Err(Error::Stale));
    assert_eq!((s.revision, s.ack), (3, 7));
    let mut missing = delta(Key { y: 2, ..a }, 0, 1, 1);
    missing[2..4].copy_from_slice(&[4, 7]);
    assert_eq!(s.apply(&missing), Err(Error::Resync));
}

#[test]
fn pool_exhaustion_rolls_back_without_retiring_confirmed_sector() {
    let mut s = Store::new(surface::PALETTE_WORDS + 3 * 3072);
    let a = Key::default();
    seed(&mut s, a, 0);
    apply(&mut s, delta(a, 0, 0, 0x1007));
    // Leave exactly one of nine directory slots free. The new palette
    // can borrow it under pressure, but its root cannot then be committed.
    for x in 1..8 {
        let other = Key { x, ..a };
        seed(&mut s, other, 0);
        apply(&mut s, delta(other, 0, 0, 0x2108));
    }
    let used = s.arena.used;
    let mut p = delta(a, 0, 63, 0x9907 | CHARGED);
    p.truncate(11);
    let mut cells = [0; 64];
    cells[63] = 0x9907 | CHARGED;
    cells[62] = 0x3408;
    codec::encode_brick(0, &cells, &[0; 64], &[], &mut p).unwrap();
    p[2] = s.revision + 1;
    for _ in 0..50 {
        assert_eq!(s.apply(&p), Err(Error::Full));
        assert_eq!(s.arena.used, used);
        assert_eq!(get(&s, a, [0; 3]), 0x1007);
        assert_eq!(get(&s, a, [3; 3]), 0);
    }
    apply(&mut s, delta(a, 0, 63, 0x9907));
    assert_eq!(get(&s, a, [3; 3]), 0x9907);
    assert_eq!(s.arena.used, used);
}

#[test]
fn invalidation_retires_only_the_changed_source_from_a_queued_octant() {
    let mut s = Store::new(1 << 20);
    let key = |x, level| Key { x, level, ..Key::default() };
    for k in [key(-2, 2), key(-1, 2), key(-1, 3)] {
        seed(&mut s, k, 0);
    }
    for x in [-2, -1] {
        apply(&mut s, delta(key(x, 2), 0, 0, 0x2208));
    }
    assert_eq!(s.pending.len(), 1);
    s.invalidate_sector(key(-1, 2));
    assert_eq!(s.advance(32), Ok(1));
    assert_eq!(get(&s, key(-1, 3), [0; 3]), 0x2208);
    assert_eq!(get(&s, key(-1, 3), [32, 0, 0]), 0);
    assert!(s.pending.is_empty());
}

#[test]
fn dirty_chain_is_immediate_through_two_then_budgeted_and_coalesced() {
    let mut s = Store::new(1 << 20);
    let key = |level| Key { x: -1, y: -1, z: -1, level };
    for l in 0..=5 {
        seed(&mut s, key(l), 0);
    }
    for k in [0x1207, 0x5513] {
        apply(&mut s, delta(key(0), 4095, 63, k));
        for l in 0..=2 {
            assert_eq!(get(&s, key(l), [63; 3]), k);
        }
        assert_eq!(s.pending.len(), 1);
        assert_eq!(get(&s, key(3), [63; 3]), 0);
    }
    assert_eq!(s.advance(0), Ok(0));
    for l in 3..=5 {
        assert_eq!(s.advance(1), Ok(1));
        assert_eq!(get(&s, key(l), [63; 3]), 0x5513);
        assert_eq!(get(&s, key(l), [62; 3]), 0);
    }
    assert_eq!(s.advance(1), Ok(0));
    apply(&mut s, delta(key(0), 4095, 63, 0));
    for _ in 3..=5 {
        s.advance(1).unwrap();
    }
    for l in 0..=5 {
        assert_eq!(get(&s, key(l), [63; 3]), 0);
    }
    assert_eq!(s.arena.used, 0);
}

#[test]
fn arriving_parents_restore_seams_and_a_uniform_sector_can_be_cut() {
    let mut s = Store::new(1 << 20);
    let fine = Key { x: 1, z: 1, ..Key::default() };
    seed(&mut s, fine, 7);
    apply(&mut s, delta(fine, 0, 63, 0x2203));
    assert_eq!(get(&s, fine, [0; 3]), 0);
    assert_eq!(get(&s, fine, [4, 0, 0]), 7);
    let p = fine.parent();
    seed(&mut s, p, 7);
    assert_eq!(get(&s, p, [32, 0, 32]), 0);
    assert_eq!(get(&s, p, [33, 1, 33]), 0x2203);
    assert_eq!(get(&s, p, [31, 0, 31]), 7);
    s.remove(p);
    seed(&mut s, p, 7);
    assert_eq!(get(&s, p, [32, 0, 32]), 0);
    s.remove(p);
    s.remove(fine);
    assert_eq!(s.arena.used, 0);
}

#[test]
fn malformed_traversal_flags_sidebands_and_fine_blocks_leave_no_writes() {
    let mut s = Store::new(1 << 20);
    let key = Key::default();
    seed(&mut s, key, 0);
    s.flush();
    let mut pane = delta(key, 0, 0, 0xf90b);
    pane[2] = 2;
    let mut fine = pane[..11].to_vec();
    let mut cells = [0; 64];
    cells[63] = 0x5507 | FINE;
    codec::encode_brick(0, &cells, &[1; 64], &[0, 0, 1, UNIFORM | 0x2403], &mut fine).unwrap();
    let mut reject = |wire: &[u32], at: usize, bits: u32| {
        let mut p = wire.to_vec();
        p[at] ^= bits;
        assert_eq!(s.apply(&p), Err(Error::Invalid), "word {at} xor {bits:x}");
        assert_eq!((s.revision, s.ack, s.arena.used), (1, 0, 0));
        assert!(s.publications.is_empty());
        assert!(s.flush().is_empty());
    };
    reject(&pane, 14, codec::TRANSLUCENT);
    reject(&pane, 14, 1 << 17);
    reject(&pane, 11, codec::SIDE);
    reject(&pane, 16, 2);
    reject(&pane, 18, 1);
    reject(&pane, 18, codec::EIGHT);
    reject(&fine, 14, codec::HAS_FINE);
    reject(&fine, 20, 1);
    reject(&fine, 21, 3);
    s.apply(&fine).unwrap();
    assert_eq!(get(&s, key, [3; 3]), 0x5507 | FINE);
}

#[test]
fn reloading_a_core_drops_old_sources_without_blank_frames() {
    let mut s = Store::new(1 << 20);
    let key = |level| Key { level, ..Key::default() };
    for l in 0..=5 {
        seed(&mut s, key(l), 0);
    }
    apply(&mut s, delta(key(0), 0, 0, 0x3708));
    assert_eq!(s.pending.len(), 1);
    assert!(s.remove(key(2))); // a job lost its source, the World must re-seed
    assert_eq!(s.advance(1), Ok(0));
    seed(&mut s, key(2), 0);
    assert_eq!(get(&s, key(2), [0; 3]), 0x3708);
    assert_eq!(s.pending.len(), 1);
    s.invalidate_sources();
    assert!(s.pending.is_empty());
    assert_eq!(get(&s, key(0), [0; 3]), 0x3708);
    seed(&mut s, key(1), 0x1407);
    assert_eq!(get(&s, key(1), [0; 3]), 0x1407);
    seed(&mut s, key(0), 0x5503);
    assert_eq!(get(&s, key(0), [0; 3]), 0x5503);
    assert_eq!(get(&s, key(1), [0; 3]), 0x1407);
}

#[test]
fn staging_counts_only_live_dirty_ranges_across_page_reuse() {
    let mut s = Store::new(1 << 20);
    let key = Key::default();
    for i in 0..64 {
        seed(&mut s, key, 0);
        apply(&mut s, delta(key, 8, i, 0x2408));
        if i % 3 == 0 {
            s.remove(key);
        }
        if i % 4 == 0 {
            continue;
        }
        let staged = s.arena.staged_words;
        let uploaded: usize = s.flush().iter().map(|u| u.words as usize).sum();
        assert_eq!(staged, uploaded);
        assert!(s.flush().is_empty());
        assert_eq!(s.arena.staged_words, 0);
    }
    s.remove(key);
    assert_eq!(s.arena.used, 0);
}

#[test]
fn successive_intents_are_absolute_and_an_old_seed_cannot_undo_a_cut() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let key = Key::default();
    seed(&mut s, key, 0);
    let k = 0x2108 | POLISHED | CHARGED;
    let row = [1, 1, 1, 9, 0, 0, k as i32];
    s.mutate(1, 0, &mut scratch, &row, &mut packet).unwrap();
    assert_eq!(&packet[..5], &[MAGIC, VERSION, 2, 1, 1]);
    assert_eq!(packet[10], 3);
    let untouched = s.active[&key].sector.address(&s.arena, brick_id([2, 0, 0]));
    let cut = [5, 1, 2, 3, 0, 1, 0, 1, 0];
    s.mutate(2, 0, &mut scratch, &cut, &mut packet).unwrap();
    assert_eq!(packet[10], 1);
    assert_eq!(s.active[&key].sector.address(&s.arena, brick_id([2, 0, 0])), untouched);
    for n in 3..=30 {
        s.mutate(n, 0, &mut scratch, &cut, &mut packet).unwrap();
        assert!(packet.is_empty() && s.publications.is_empty());
        assert_eq!(s.overlay.bricks, 3);
    }
    s.remove(key);
    assert_eq!(s.arena.used, 0);
    assert_eq!(s.kind(1, 0, 0), k);
    seed(&mut s, key, 0);
    assert_eq!(s.kind(1, 0, 0), k);
    assert_eq!(s.kind(2, 0, 0), 0);
    assert_eq!(s.kind(3, 0, 0), k);
    assert_eq!(s.ack, 30);
}

#[test]
fn new_intent_and_bmd2_replay_match_over_negative_seam_and_late_parents() {
    let mut s = Store::new(1 << 20);
    let mut remote = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let key = |x, level| Key { x, level, ..Key::default() };
    for x in [-1, 0] {
        for world in [&mut s, &mut remote] {
            seed(world, key(x, 0), 0);
        }
    }
    let row = [1, 1, -1, 1, 0, 0, 0x4103];
    s.mutate(1, 0, &mut scratch, &row, &mut packet).unwrap();
    assert_eq!(packet[4], 2);
    remote.apply(&packet).unwrap();
    for x in [-1, 0] {
        assert_eq!(s.kind(x, 0, 0), remote.kind(x, 0, 0));
        seed(&mut s, key(x, 1), 0);
        seed(&mut s, key(x, 2), 0);
        assert_eq!(get(&s, key(x, 2), [(x & 63) as usize, 0, 0]), 0x4103);
    }
    s.mutate(2, 0, &mut scratch, &[0, 0, 0, 0, 4, 0], &mut packet).unwrap();
    for x in [-1, 0] {
        for level in 0..=2 {
            assert_eq!(get(&s, key(x, level), [(x & 63) as usize, 0, 0]), 0);
        }
    }
}

#[test]
fn bad_or_out_of_order_intents_and_allocation_failure_do_not_commit() {
    let mut s = Store::new(surface::PALETTE_WORDS);
    let key = Key::default();
    seed(&mut s, key, 0);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let row = [1, 1, 1, 9, 0, 0, 3];
    for (intent, n, error) in [(0, 7, Error::Stale), (2, 7, Error::Resync), (1, 4, Error::Invalid), (1, 7, Error::Full)] {
        assert_eq!(s.mutate(intent, 0, &mut scratch, &row[..n], &mut packet), Err(error));
        assert_eq!((s.revision, s.ack, s.overlay.bricks, s.arena.used), (1, 0, 0, 0));
        assert_eq!(s.kind(1, 0, 0), 0);
        assert!(s.publications.is_empty());
    }
}

#[test]
fn mutable_fine_strokes_survive_replacement_of_an_adjacent_cell_and_reseed() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    scratch.finer = true;
    let mut packet = vec![];
    let key = Key::default();
    seed(&mut s, key, 0);
    let k = 0xf20b | POLISHED | CHARGED;
    for (n, tag, x) in [(1, 3, 0), (2, 4, 8)] {
        s.mutate(n, 0, &mut scratch, &[tag, 1, x, x + 1, 0, 0, k as i32], &mut packet).unwrap();
    }
    s.mutate(3, 0, &mut scratch, &[2, 1, 2, 3, 0, 0, 9], &mut packet).unwrap();
    s.remove(key);
    seed(&mut s, key, 0);
    let sector = s.active[&key].sector;
    for bit in 0..2 {
        assert_eq!(sector.cell(&s.arena, 0, bit), k | FINE);
        let (eight, words) = sector.fine(&s.arena, 0, bit).unwrap();
        assert_eq!(eight, bit == 1);
        assert_eq!(words[0], 1);
        assert_eq!(*words.last().unwrap(), UNIFORM | k as u32);
    }
    assert_eq!(s.kind(2, 0, 0), 9);
}

#[test]
fn permanent_air_survives_temporary_rubble_and_mixed_brick_reseeding() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let key = Key::default();
    seed(&mut s, key, 0x2108);
    s.mutate(1, 0, &mut scratch, &[5, 1, 0, 64, 0, 64, 0, 64, 0], &mut packet).unwrap();
    assert_eq!(s.overlay.bricks, 4096);
    assert!(s.overlay.sectors[&key].images.is_empty());
    let row = |x, kind| [1, 1, x, x + 1, 0, 0, kind];
    s.mutate(2, 0, &mut scratch, &row(31, 0x5509), &mut packet).unwrap();
    s.mutate(3, 7, &mut scratch, &row(48, 0x5518), &mut packet).unwrap();
    assert_eq!(s.overlay.sectors[&key].images.len(), 2);
    s.retire(4, 7, &mut packet).unwrap();
    s.remove(key);
    assert_eq!(s.kind(48, 0, 0), 0);
    assert_eq!(s.overlay.bricks, 4096);
    assert_eq!(s.overlay.sectors[&key].images.len(), 1);
    seed(&mut s, key, 0x3308);
    for x in 0..64 {
        assert_eq!(s.kind(x, 0, 0), if x == 31 { 0x5509 } else { 0 });
    }
    s.mutate(5, 0, &mut scratch, &row(31, 0), &mut packet).unwrap();
    assert_eq!(s.overlay.bricks, 4096);
    assert!(s.overlay.sectors[&key].images.is_empty());
}

#[test]
fn an_evicted_multi_brick_paint_is_sorted_when_reinstalled() {
    let mut store = Store::new(1 << 20);
    let key = Key::default();
    seed(&mut store, key, 0);
    let mut scratch = crate::Scratch::new();
    let mut patch = Vec::new();
    let words = [5, 1, 0, 64, 1, 9, 0, 32, 0x7703];
    store.mutate(1, 0, &mut scratch, &words, &mut patch).unwrap();
    store.remove(key);
    seed(&mut store, key, 0);
    for i in 0..64 {
        assert_eq!(store.kind(i, 8, i / 2), 0x7703);
    }
}

#[test]
fn cold_edits_and_evictions_during_filtering_reach_the_held_coarse_box() {
    let mut store = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut patch = Vec::new();
    let y = 8192;
    let key = |level| Key { x: -1, y: y >> (6 + level), z: 0, level };
    let value = |s: &Store, level| get(s, key(level), [63, 0, 0]);
    let finish = |s: &mut Store| {
        while !s.pending.is_empty() {
            s.advance(1).unwrap();
        }
    };
    for level in 1..=5 {
        seed(&mut store, key(level), 0);
    }
    store.mutate(1, 0, &mut scratch, &[1, 1, -1, 0, y, 0, 0x7703], &mut patch).unwrap();
    assert_eq!(value(&store, 1), 0x7703);
    assert_eq!(value(&store, 2), 0x7703);
    store.remove(key(2));
    finish(&mut store);
    assert_eq!(value(&store, 5), 0x7703);
    store.mutate(2, 0, &mut scratch, &[1, 1, -1, 0, y, 0, 0], &mut patch).unwrap();
    finish(&mut store);
    assert_eq!(value(&store, 5), 0);
    seed(&mut store, key(2), 0);
    finish(&mut store);
    assert!((1..=5).all(|i| value(&store, i) == 0));
    assert_eq!(store.ack, 2);
}

#[test]
fn retiring_the_last_temporary_cover_releases_the_whole_chain_for_new_seeds() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y = 8192;
    let key = |level| Key { x: -1, y: y >> (6 + level), z: 0, level };
    let row = |kind| [1, 1, -1, 0, y, 0, kind];
    for l in 0..=5 {
        seed(&mut s, key(l), 0);
    }
    s.mutate(1, 17, &mut scratch, &row(0x7708), &mut packet).unwrap();
    s.mutate(2, 18, &mut scratch, &row(0x5509), &mut packet).unwrap();
    s.retire(3, 17, &mut packet).unwrap();
    while !s.pending.is_empty() {
        s.advance(1).unwrap();
    }
    assert_eq!(get(&s, key(5), [63, 0, 0]), 0x5509);
    s.remove(key(2));
    s.retire(4, 18, &mut packet).unwrap();
    assert!(!packet.is_empty()); // The page still needs the absolute restoration.
    while !s.pending.is_empty() {
        s.advance(1).unwrap();
    }
    assert_eq!(get(&s, key(5), [63, 0, 0]), 0);
    // New survey data (e.g. furniture fallback) must replace the old base.
    for l in (0..=5).rev() {
        seed(&mut s, key(l), 0x3308);
        assert_eq!(get(&s, key(l), [63, 0, 0]), 0x3308, "retired cover shadowed L{l}");
    }
    assert_eq!(s.overlay.bricks, 0);
    assert!(!s.overlay.live && s.overlay.sectors.is_empty() && s.pending.is_empty());
}

#[test]
fn retiring_one_brick_keeps_a_permanent_sibling_and_its_parents() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y = 8192;
    let key = |level| Key { y: y >> (6 + level), level, ..Key::default() };
    let row = |x, kind| [1, 1, x, x + 1, y, 0, kind];
    s.mutate(1, 7, &mut scratch, &row(0, 0x2208), &mut packet).unwrap();
    s.mutate(2, 0, &mut scratch, &row(4, 0x5518), &mut packet).unwrap();
    s.retire(3, 7, &mut packet).unwrap();
    while !s.pending.is_empty() {
        s.advance(1).unwrap();
    }
    assert_eq!(s.overlay.bricks, 1);
    for l in (0..=5).rev() {
        seed(&mut s, key(l), 0);
        assert_eq!(get(&s, key(l), [4 >> l, 0, 0]), 0x5518, "lost permanent L{l}");
    }
}

#[test]
fn retired_ancestors_release_during_a_busy_cascade_and_never_hide_fresh_near_seeds() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y = 8192;
    let key = |level| Key { y: y >> (6 + level), level, ..Key::default() };
    let row = |x| [1, 1, x, x + 1, y, 0, 0x2208];
    s.mutate(1, 7, &mut scratch, &row(0), &mut packet).unwrap();
    s.retire(2, 7, &mut packet).unwrap();
    s.mutate(3, 0, &mut scratch, &row(4096), &mut packet).unwrap();
    assert!(!s.pending.is_empty());
    for l in 1..=2 {
        seed(&mut s, key(l), 0x3308);
        assert_eq!(get(&s, key(l), [0; 3]), 0x3308);
    }
    assert_eq!(s.advance(1), Ok(1));
    assert!(!s.pending.is_empty() && !s.overlay.sectors.contains_key(&key(2)));
}

#[test]
fn confirmed_retirement_releases_only_temporary_records_even_across_cold_seams() {
    let mut s = Store::new(1 << 20);
    let mut eye = Confirmed::default();
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y = 8192;
    let key = [0, y >> 6, 0];
    seed(&mut s, Key { y: y >> 6, ..Key::default() }, 0);
    let row = |lo, hi, kind| [1, 1, lo, hi, y, 0, kind];
    s.mutate(1, 12, &mut scratch, &row(-1, 5, 0x2208), &mut packet).unwrap();
    eye.accept(&packet, &s.damage).unwrap();
    assert!(eye.holds(&key));
    // Permanent paint matching the temporary layer still changes the underlay.
    s.mutate(2, 0, &mut scratch, &row(4, 5, 0x2208), &mut packet).unwrap();
    eye.accept(&packet, &s.damage).unwrap();
    s.retire(3, 12, &mut packet).unwrap();
    // Both the resident and cold temporary brick have a release index.
    assert_eq!(&s.damage[4..], &[confirmed::RELEASE, 2, 0, 1]);
    for invalid in [vec![], vec![0], vec![2]] {
        let mut bad = s.damage[..7].to_vec();
        bad.extend(invalid);
        assert_eq!(eye.accept(&packet, &bad), Err(Error::Invalid));
        assert_eq!(eye.get(0, y, 0), Some(0x2208));
    }
    eye.accept(&packet, &s.damage).unwrap();
    assert!(!eye.holds(&[-1, y >> 6, 0]));
    assert_eq!(eye.get(0, y, 0), None);
    assert_eq!(eye.get(4, y, 0), Some(0x2208));
    assert!(eye.touches([4, y, 0], [4, y, 0], true));
}

#[test]
fn failed_retirement_keeps_the_cover_and_can_retry_without_losing_later_writes() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y = 8192;
    let key = |level| Key { y: y >> (6 + level), level, ..Key::default() };
    let row = |x, kind| [1, 1, x, x + 1, y, 0, kind];
    seed(&mut s, key(0), 0);
    s.mutate(1, 0, &mut scratch, &row(32, 0x3308), &mut packet).unwrap();
    s.mutate(2, 7, &mut scratch, &row(0, 0x2208), &mut packet).unwrap();
    s.flush();
    s.arena.staging_limit = 1;
    assert_eq!(s.retire(3, 7, &mut packet), Err(Error::Budget));
    assert_eq!((s.ack, s.overlay.bricks, s.kind(0, y, 0)), (2, 2, 0x2208));
    s.arena.staging_limit = 0;
    s.retire(3, 7, &mut packet).unwrap();
    assert_eq!(s.overlay.bricks, 1);
    s.mutate(4, 0, &mut scratch, &row(0, 0x5518), &mut packet).unwrap();
    while !s.pending.is_empty() {
        s.advance(1).unwrap();
    }
    seed(&mut s, key(5), 0);
    assert_eq!(get(&s, key(5), [0; 3]), 0x5518);
    assert_eq!(get(&s, key(5), [1, 0, 0]), 0x3308);
}

#[test]
fn fallback_during_retirement_cannot_reapply_old_ground_to_new_distant_seeds() {
    for resident in [false, true] {
        for advance in 0..3 {
            let mut s = Store::new(1 << 20);
            let mut scratch = crate::Scratch::new();
            let mut packet = vec![];
            let y = 8192;
            let key = |level| Key { y: y >> (6 + level), level, ..Key::default() };
            if resident {
                for level in 0..=5 {
                    seed(&mut s, key(level), 0);
                }
            }
            s.mutate(1, 7, &mut scratch, &[1, 1, 0, 1, y, 0, 0x2208], &mut packet).unwrap();
            while !s.pending.is_empty() {
                s.advance(1).unwrap();
            }
            s.retire(2, 7, &mut packet).unwrap();
            for _ in 0..advance {
                s.advance(1).unwrap();
            }
            s.invalidate_sources();
            for levels in [3..=5, 0..=2] {
                for level in levels.rev() {
                    seed(&mut s, key(level), 0x3308);
                }
                while !s.pending.is_empty() {
                    s.advance(1).unwrap();
                }
            }
            for level in 0..=5 {
                assert_eq!(get(&s, key(level), [0; 3]), 0x3308, "resident={resident} after {advance} slices at L{level}");
            }
            assert!(s.overlay.sectors.is_empty());
        }
    }
}

#[test]
fn fallback_filters_each_brick_in_a_shared_job() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y = 8192;
    let l3 = Key { y: y >> 9, level: 3, ..Key::default() };
    let row = |x| [1, 1, x, x + 1, y, 0, 0x2208];
    s.mutate(1, 7, &mut scratch, &row(0), &mut packet).unwrap();
    s.retire(2, 7, &mut packet).unwrap();
    s.mutate(3, 0, &mut scratch, &row(32), &mut packet).unwrap();
    assert_eq!(s.pending.len(), 1);
    s.invalidate_sources();
    seed(&mut s, l3, 0x3308);
    while !s.pending.is_empty() {
        s.advance(1).unwrap();
    }
    assert_eq!(get(&s, l3, [0; 3]), 0x3308);
    assert_eq!(get(&s, l3, [4, 0, 0]), 0x2208);
}

#[test]
fn invalidating_makers_keeps_cold_edits_waiting_for_distant_levels() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y = 8192;
    let key = Key { y: y >> 11, level: 5, ..Key::default() };
    s.mutate(1, 0, &mut scratch, &[1, 1, 0, 1, y, 0, 0x5518], &mut packet).unwrap();
    s.advance(1).unwrap(); // L3 ready, L4 still queued, no resident source
    s.invalidate_sources();
    while !s.pending.is_empty() {
        s.advance(1).unwrap();
    }
    seed(&mut s, key, 0);
    assert_eq!(get(&s, key, [0; 3]), 0x5518);
}

#[test]
fn retiring_overlapping_groups_restores_only_cells_they_still_own() {
    let key = Key::default();
    for order in [[17, 18], [18, 17]] {
        let mut s = Store::new(1 << 20);
        let mut scratch = crate::Scratch::new();
        let mut packet = vec![];
        seed(&mut s, key, 0x1203);
        let row = |x0, x1, v| [1, 1, x0, x1, 2, 3, v];
        s.mutate(1, 17, &mut scratch, &row(0, 4, 0x7708), &mut packet).unwrap();
        s.mutate(2, 18, &mut scratch, &row(1, 3, 0x5509), &mut packet).unwrap();
        // The second cell has the same value as its newest owner.
        s.mutate(3, 0, &mut scratch, &row(2, 4, 0x5509), &mut packet).unwrap();
        s.retire(4, order[0], &mut packet).unwrap();
        assert_eq!(s.kind(1, 2, 3), if order[0] == 17 { 0x5509 } else { 0x7708 });
        s.remove(key);
        s.retire(5, order[1], &mut packet).unwrap();
        seed(&mut s, key, 0x1203);
        assert_eq!([0, 1, 2, 3].map(|x| s.kind(x, 2, 3)), [0x1203, 0x1203, 0x5509, 0x5509]);
        assert_eq!(s.ack, 5);
        assert_eq!(s.retire(5, order[1], &mut packet), Err(Error::Stale));
        s.retire(6, order[1], &mut packet).unwrap();
        assert!(packet.is_empty());
    }
}

#[test]
fn permanent_edits_reach_through_removable_air_and_matching_paint() {
    let key = Key::default();
    for edit in [&[0, 19, 18, 18, 4, 0][..], &[3, 1, 76, 77, 72, 72, 0], &[0, 19, 18, 18, 3, 0x5503]] {
        let mut scratch = crate::Scratch::new();
        scratch.finer = true;
        let mut packet = vec![];
        // Hiding the entire wall exercises both the empty-root and the
        // empty-brick shortcuts. Paint can also match the visible layer.
        let wall = [5, 1, 16, 24, 16, 20, 16, 20, 0x1203];
        let mut cover = wall;
        cover[8] = if edit.last() == Some(&0) { 0 } else { 0x5503 };
        let mut expected = Store::new(1 << 20);
        let mut s = Store::new(1 << 20);
        for world in [&mut expected, &mut s] {
            seed(world, key, 0);
            world.mutate(1, 0, &mut scratch, &wall, &mut packet).unwrap();
        }
        expected.mutate(2, 0, &mut scratch, edit, &mut packet).unwrap();
        s.mutate(2, 17, &mut scratch, &cover, &mut packet).unwrap();
        s.mutate(3, 0, &mut scratch, edit, &mut packet).unwrap();
        s.retire(4, 17, &mut packet).unwrap();
        s.remove(key);
        seed(&mut s, key, 0);
        assert_eq!(s.kind(19, 18, 18), expected.kind(19, 18, 18), "{edit:?}");
        assert!(s.overlay.sectors[&key] == expected.overlay.sectors[&key], "{edit:?}");
    }
}

#[test]
fn reductions_ignore_provisional_neighbours_even_after_eviction() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y = 8192;
    let key = |level| Key { x: 0, y: y >> (6 + level), z: 0, level };
    let preview = |s: &mut Store| {
        let mut p = vec![];
        codec::encode_sector(key(0), &[0x2203], None, true, &mut p).unwrap();
        p[2] = s.revision + 1;
        p[3] = s.ack;
        s.apply_changes(&p, Default::default(), true).unwrap();
    };
    preview(&mut s);
    for level in 1..=2 {
        seed(&mut s, key(level), 0);
    }
    s.mutate(1, 0, &mut scratch, &[1, 1, 0, 1, y, 0, 0x7703], &mut packet).unwrap();
    assert_eq!(get(&s, key(1), [2, 0, 0]), 0);
    s.remove(key(0));
    preview(&mut s);
    s.remove(key(0));
    for level in 1..=2 {
        for reinstall in [false, true] {
            if reinstall {
                s.remove(key(level));
                seed(&mut s, key(level), 0);
            }
            assert_eq!(get(&s, key(level), [0; 3]), 0x7703);
            assert_eq!(get(&s, key(level), [2, 0, 0]), 0, "L{level} reinstalled {reinstall}");
        }
    }
}


#[test]
fn failed_commit_cannot_change_a_hidden_wall() {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    seed(&mut s, Key::default(), 0x1203);
    s.mutate(1, 17, &mut scratch, &[1, 1, 19, 20, 18, 18, 0], &mut packet).unwrap();
    s.flush();
    s.arena.staging_limit = 1;
    assert_eq!(s.mutate(2, 0, &mut scratch, &[0, 19, 18, 18, 4, 0], &mut packet), Err(Error::Budget));
    s.arena.staging_limit = 0;
    assert_eq!(s.ack, 1);
    assert_eq!(s.kind(19, 18, 18), 0);
    s.retire(2, 17, &mut packet).unwrap();
    assert_eq!(s.kind(19, 18, 18), 0x1203);
}

#[test]
fn blast_brick_mask_i32_matches_scratch_and_blown_across_mixed_materials() {
    use crate::kinds::{self, CHARGED, FINE, POLISHED, RUBBLE};
    use crate::scratch::{BLAST_I32_MAX_RADIUS, BlastBounds, Scratch, blast_brick_mask_i32, blast_cell_hits_i32, blown, lumps};

    // Mixed-material bricks across negative, origin, and SF Bay coordinates.
    let origins = [[-64, -12, -68], [-4, 0, -4], [0, 0, 0], [52008, 72, 67056]];
    let radii = [1, 2, 3, 4, 8, 12, 24, 64, BLAST_I32_MAX_RADIUS];
    for origin in origins {
        let mut cells = [0 as Kind; 64];
        let mut mats = [0u8; 64];
        let mut occ = 0u64;
        for bit in 0..64 {
            let mat = ((bit % 15) + 1) as u8;
            let flags = match bit % 5 {
                0 => CHARGED,
                1 => FINE,
                2 => POLISHED,
                3 => RUBBLE,
                _ => 0,
            };
            let k = kinds::kind(mat, (bit as u8).wrapping_mul(17)) | flags;
            if bit % 11 != 0 {
                cells[bit] = k;
                mats[bit] = mat;
                occ |= 1u64 << bit;
            }
        }
        for &r in &radii {
            for offset in [[0, 0, 0], [2, 1, 3], [-5, 4, -7], [11, -9, 13]] {
                let centre = [origin[0] + offset[0], origin[1] + offset[1], origin[2] + offset[2]];
                let seed = lumps(&centre);
                let mask = blast_brick_mask_i32(origin, occ, &mats, centre, r, seed);
                let bb = BlastBounds::new(centre, r, seed);
                for bit in 0..64 {
                    let [lx, ly, lz] = codec::xyz(bit);
                    let wx = origin[0] + lx as i32;
                    let wy = origin[1] + ly as i32;
                    let wz = origin[2] + lz as i32;
                    let expected = if (occ >> bit) & 1 != 0 {
                        let dx = wx as i64 - centre[0] as i64;
                        let dy = wy as i64 - centre[1] as i64;
                        let dz = wz as i64 - centre[2] as i64;
                        let d2 = dx * dx + dy * dy + dz * dz;
                        let hit_blown = blown([wx as i64, wy as i64, wz as i64], cells[bit], centre.map(i64::from), r as i64, seed);
                        let hit_bb = bb.hits(wx as i64, wy as i64, wz as i64, d2, cells[bit]);
                        assert_eq!(hit_blown, hit_bb);
                        assert_eq!(hit_blown, blast_cell_hits_i32([wx, wy, wz], mats[bit], centre, r, seed));
                        hit_blown
                    } else {
                        false
                    };
                    assert_eq!(((mask >> bit) & 1) != 0, expected, "origin={origin:?} r={r} centre={centre:?} bit={bit} mat={}", mats[bit]);
                }
            }
        }
    }

    // Small blasts (r <= 3) must NOT carve STEEL even at distance 0 (out = (3 * 32) >> 7 = 0).
    let steel_mats = [kinds::STEEL; 64];
    for r in 1..=3 {
        assert_eq!(blast_brick_mask_i32([0, 0, 0], u64::MAX, &steel_mats, [1, 1, 1], r, lumps(&[1, 1, 1])), 0);
    }
    // Invalid / oversized radii fail closed to 0.
    assert_eq!(blast_brick_mask_i32([0, 0, 0], u64::MAX, &steel_mats, [1, 1, 1], 0, 0), 0);
    assert_eq!(blast_brick_mask_i32([0, 0, 0], u64::MAX, &steel_mats, [1, 1, 1], -5, 0), 0);
    assert_eq!(blast_brick_mask_i32([0, 0, 0], u64::MAX, &steel_mats, [1, 1, 1], BLAST_I32_MAX_RADIUS + 1, 0), 0);

    // Full Scratch::blast sector parity on a mixed-material wall at negative coordinates.
    let mut s = Scratch::new();
    s.start(-1, 0, -1, 0);
    for y in 0..64 {
        for z in 0..64 {
            for x in 0..64 {
                let mat = (((x + y * 3 + z * 7) % 15) + 1) as u8;
                s.cells[at(x, y, z)] = kinds::kind(mat, 0) | if (x + z) & 1 == 0 { CHARGED } else { 0 };
            }
        }
    }
    let before = s.cells.clone();
    let centre = [-32, 28, -30];
    let r = 12;
    let seed = lumps(&centre);
    s.blast(centre, r, seed);
    for id in 0..4096 {
        let [bx, by, bz] = codec::brick_xyz(id);
        let origin = [-64 + (bx as i32) * 4, (by as i32) * 4, -64 + (bz as i32) * 4];
        let mut mats = [0u8; 64];
        let mut occ = 0u64;
        for bit in 0..64 {
            let [lx, ly, lz] = codec::xyz(bit);
            let k = before[at(bx * 4 + lx, by * 4 + ly, bz * 4 + lz)];
            if k != 0 {
                occ |= 1u64 << bit;
                mats[bit] = kinds::material(k);
            }
        }
        let carved = blast_brick_mask_i32(origin, occ, &mats, centre, r, seed);
        for bit in 0..64 {
            let [lx, ly, lz] = codec::xyz(bit);
            let after_k = s.cells[at(bx * 4 + lx, by * 4 + ly, bz * 4 + lz)];
            assert_eq!(after_k == 0, ((carved >> bit) & 1) != 0, "sector brick {id} bit {bit}");
        }
    }
}

#[test]
fn predicted_openings_ring_overflow_and_rollback_rescue_keep_bodies_untrapped() {
    use crate::bodies::{Bodies, Body};
    use crate::kinds::{BRICK, OWN, kind};
    use crate::scratch::BoxRun;
    use crate::Edit;

    let mut bodies = Bodies::with_unshifted_origin();
    let gy = crate::city::ground(24, 22);
    // Place a solid brick wall standing on the ground at x = 20..28, y = gy..gy+12, z = 16..28.
    let wall = Edit::Boxes(vec![BoxRun { x0: 20, x1: 28, y0: gy, y1: gy + 12, z0: 16, z1: 28, kind: kind(BRICK, OWN) }]);
    bodies.ground.push(wall, false, None);
    assert!(bodies.ground.stops(24, gy + 4, 22));

    // Spawn a living figure standing in open air just outside the wall at (13, gy + 1, 21).
    let id = bodies.figure([2, 4, 2], [13, gy + 1, 21]);
    assert_ne!(id, 0);

    // Predict a blast through the wall at (24, gy + 4, 22), radius 8.
    assert!(bodies.predict_blast(1, [24, gy + 4, 22], 8));
    assert_eq!(bodies.ground.predicted.len(), 1);
    // Speculative opening makes the wall passable immediately before authoritative commit.
    assert!(!bodies.ground.stops(24, gy + 4, 22));
    assert_eq!(bodies.ground.kind_no_alloc(24, gy + 4, 22), 0);

    // Simulate the living body moving inside the predicted opening (e.g. high-speed entry).
    assert!(bodies.place(id, [24.0, (gy + 4) as f32, 22.0], [0.0, 0.0, 0.0, 1.0]));
    // Authoritative rejection rolls back intent 1: wall becomes solid again AND body is rescued out.
    let rescued = bodies.rollback_predicted_blast(1);
    assert_eq!(rescued, 1, "body inside rolled-back predicted opening must be rescued");
    assert!(bodies.ground.stops(24, gy + 4, 22), "wall must be solid again after rollback");
    let idx = bodies.list.iter().position(|b: &Body| b.id == id).unwrap();
    let b = &bodies.list[idx];
    let c0 = bodies.origin.cell(b.pos);
    assert!(!bodies.ground.stops(c0[0], c0[1], c0[2]), "rescued body center must not be trapped in solid");
    for &p in &b.points {
        let wp = [b.pos[0] + p[0], b.pos[1] + p[1], b.pos[2] + p[2]];
        let c = bodies.origin.cell(wp);
        assert!(!bodies.ground.stops(c[0], c[1], c[2]), "rescued body point {c:?} must not overlap solid");
    }

    // Verify bounded replay-ring cap (32 intents) fails closed on the 33rd and accepts again after ack.
    for seq in 2..=33u32 {
        assert!(bodies.predict_blast(seq, [24, gy + 4, 22], 4), "intent {seq} should fit");
    }
    assert_eq!(bodies.ground.predicted.len(), 32);
    assert!(!bodies.predict_blast(34, [24, gy + 4, 22], 4), "33rd concurrent intent must fail closed on ring overflow");
    assert!(!bodies.predict_blast(33, [24, gy + 4, 22], 4), "non-monotonic intent must fail closed");
    bodies.ack_predicted_blasts(33);
    assert!(bodies.ground.predicted.is_empty());
    assert!(bodies.predict_blast(34, [24, gy + 4, 22], 4), "ring accepts new intents after ack drains");
    bodies.ack_predicted_blasts(34);
}

#[test]
fn speculative_prediction_preserves_joint_anchors_and_rescues_deep_buried_spawns() {
    use crate::bodies::{Bodies, Body};
    use crate::kinds::{BRICK, OWN, kind};
    use crate::scratch::BoxRun;
    use crate::Edit;

    let mut bodies = Bodies::with_unshifted_origin();
    let gy = crate::city::ground(40, 40);
    // 80x40x80 solid brick block standing on the ground.
    let block = Edit::Boxes(vec![BoxRun {
        x0: 0, x1: 80, y0: gy, y1: gy + 40, z0: 0, z1: 80, kind: kind(BRICK, OWN),
    }]);
    bodies.ground.push(block, false, None);

    // 1. Finding 3: anchored world-cell hinge must NOT break under a speculative blast + step + rollback.
    let anchor = [40, gy + 38, 40];
    assert!(bodies.ground.solid_confirmed(anchor[0], anchor[1], anchor[2]));
    let door = bodies.figure([2, 4, 2], [40, gy + 41, 40]);
    assert_ne!(door, 0);
    let joint = bodies.add_hinge(0, door, [40.0, (gy + 39) as f32, 40.0], [0.0, 1.0, 0.0], anchor);
    assert_ne!(joint, 0);
    assert_eq!(bodies.joints.active_count(), 1);

    assert!(bodies.predict_blast(1, anchor, 6));
    assert!(!bodies.ground.solid(anchor[0], anchor[1], anchor[2]), "speculative opening visible to movement");
    assert!(bodies.ground.solid_confirmed(anchor[0], anchor[1], anchor[2]), "confirmed solidity preserved for anchors");
    bodies.advance(1.0 / 60.0);
    assert_eq!(bodies.joints.active_count(), 1, "speculative blast must not permanently destroy joint anchors");
    let _ = bodies.rollback_predicted_blast(1);
    assert_eq!(bodies.joints.active_count(), 1, "joint must remain intact after rollback");
    assert!(bodies.ground.solid(anchor[0], anchor[1], anchor[2]));

    // 2. Finding 4: figure spawned directly inside a speculative opening in the middle of an 80-cell-wide block
    // (no pre-entry safe pose, > 32 cells from any horizontal edge) must be rescued cleanly on rollback.
    let deep = [40, gy + 6, 40];
    assert!(bodies.predict_blast(2, deep, 6));
    let buried_id = bodies.figure([2, 4, 2], [39, gy + 4, 39]);
    assert_ne!(buried_id, 0);
    let rescued = bodies.rollback_predicted_blast(2);
    assert!(rescued >= 1, "deeply buried spawn inside 80-cell block must be rescued on rollback");
    let idx = bodies.list.iter().position(|b: &Body| b.id == buried_id).unwrap();
    let b = &bodies.list[idx];
    let c0 = bodies.origin.cell(b.pos);
    assert!(!bodies.ground.stops(c0[0], c0[1], c0[2]), "rescued body center {c0:?} must be in open air");
    for &p in &b.points {
        let wp = [b.pos[0] + p[0], b.pos[1] + p[1], b.pos[2] + p[2]];
        let c = bodies.origin.cell(wp);
        assert!(!bodies.ground.stops(c[0], c[1], c[2]), "rescued body point {c:?} must not overlap solid");
    }

    // 3. Wide (>200 cells) & tall (>2500 cells) solid column rescue: horizontal/downward search cannot exit,
    // so Candidate 3 ascends exponentially past the 2600-cell roof to verified open air.
    let gy_tall = crate::city::ground(220, 220);
    let tall = Edit::Boxes(vec![BoxRun {
        x0: 100, x1: 340, y0: gy_tall - 20, y1: gy_tall + 2600, z0: 100, z1: 340, kind: kind(BRICK, OWN),
    }]);
    bodies.ground.push(tall, false, None);
    let tall_center = [220, gy_tall + 10, 220];
    assert!(bodies.predict_blast(3, tall_center, 6));
    let tall_id = bodies.figure([2, 4, 2], [219, gy_tall + 8, 219]);
    assert_ne!(tall_id, 0);
    assert_eq!(bodies.rollback_predicted_blast(3), 1);
    let tidx = bodies.list.iter().position(|b: &Body| b.id == tall_id).unwrap();
    let tb = &bodies.list[tidx];
    let tc0 = bodies.origin.cell(tb.pos);
    assert!(tc0[1] >= gy_tall + 2600, "rescued body must clear the 2600-cell column roof (at y={})", tc0[1]);
    assert!(!bodies.ground.stops(tc0[0], tc0[1], tc0[2]), "tall column rescue pose must be verified open air");
}

#[test]
fn phase5_arbitrary_rgb565_pbr_roundtrips_without_collapsing_to_palette() {
    use crate::kinds::{BRICK, GLASS, LAMP, PLASTER, STEEL};

    let mut s = Store::new(1 << 20);
    let key = Key::default();
    seed(&mut s, key, 0);

    // 1. Mixed brick with arbitrary 65K RGB565 colors + nonlinear sqrt(r) roughness + metallic + emissive.
    let c_brick = surface::pack_surface(0.73, 0.29, 0.19, BRICK, 0.88, 0.0, 0.0, false, false);
    let c_plaster = surface::pack_surface(0.91, 0.77, 0.62, PLASTER, 0.64, 0.0, 0.0, false, false);
    let c_chrome = surface::pack_surface(0.84, 0.86, 0.90, STEEL, 0.12, 0.95, 0.0, false, false);
    let c_neon = surface::pack_surface(0.10, 0.92, 0.98, LAMP, 0.25, 0.0, 3.4, false, false);
    let c_glass = surface::pack_surface(0.32, 0.61, 0.78, GLASS, 0.05, 0.0, 0.6, false, true);

    let mut attrs = [0u32; 64];
    for (i, slot) in attrs.iter_mut().enumerate() {
        *slot = match i % 5 {
            0 => c_brick,
            1 => c_plaster,
            2 => c_chrome,
            3 => c_neon,
            _ => c_glass,
        };
    }

    let mut packet = vec![MAGIC, VERSION, 0, 0, 1, 0, 0, 0, 0, 0, 1];
    codec::encode_brick_attrs(0, &attrs, &mut packet);
    apply(&mut s, packet);

    for (bit, &expected) in attrs.iter().enumerate() {
        let got = s.active[&key].sector.attr(&s.arena, 0, bit);
        assert_eq!(got, expected, "bit {bit} SurfaceAttr must roundtrip bit-exact");
    }

    // Verify nonlinear sqrt(r) roughness, metallic, emissive, and materialClass decode accurately.
    assert!((surface::roughness(c_glass) - 0.05).abs() < 0.02);
    assert!((surface::roughness(c_chrome) - 0.12).abs() < 0.03);
    assert!((surface::metallic(c_chrome) - 1.0).abs() < 0.15);
    assert!((surface::emissive(c_neon) - 3.43).abs() < 0.3);
    assert_eq!(surface::material(c_neon), LAMP);

    // 2. Two distinct arbitrary RGB565 colors sharing the same material class must NOT collapse to UNIFORM.
    let mut two_tone = [0u32; 64];
    let tone_a = surface::pack_surface(0.67, 0.34, 0.21, BRICK, 0.85, 0.0, 0.0, false, false);
    let tone_b = surface::pack_surface(0.41, 0.22, 0.16, BRICK, 0.85, 0.0, 0.0, false, false);
    assert_ne!(tone_a & 0xffff, tone_b & 0xffff);
    for i in 0..64 {
        two_tone[i] = if i < 32 { tone_a } else { tone_b };
    }
    let mut p2 = vec![MAGIC, VERSION, 0, 0, 1, 0, 0, 0, 0, 0, 1];
    codec::encode_brick_attrs(1, &two_tone, &mut p2);
    apply(&mut s, p2);
    assert_eq!(s.active[&key].sector.attr(&s.arena, 1, 0), tone_a);
    assert_eq!(s.active[&key].sector.attr(&s.arena, 1, 63), tone_b);
    let brick_rec = record(&s, key, 1);
    assert_eq!(brick_rec[3] & UNIFORM, 0, "multi-RGB565 brick must never be tagged UNIFORM");

    // 3. Snapshot roundtrip preserves arbitrary RGB565/PBR identically.
    let mut snap = Vec::new();
    s.active[&key].sector.snapshot(&s.arena, key, &mut snap).unwrap();
    let mut s2 = Store::new(1 << 20);
    apply(&mut s2, snap);
    for (bit, &expected) in attrs.iter().enumerate() {
        assert_eq!(s2.active[&key].sector.attr(&s2.arena, 0, bit), expected);
    }
    assert_eq!(s2.active[&key].sector.attr(&s2.arena, 1, 0), tone_a);
    assert_eq!(s2.active[&key].sector.attr(&s2.arena, 1, 63), tone_b);
}

#[test]
fn phase5_edit_eviction_reload_and_undo_preserve_untouched_authored_attrs() {
    use crate::kinds::{CONCRETE, WOOD};
    let mut s = Store::new(1 << 20);
    let key = Key::default();
    seed(&mut s, key, 0);

    // Install brick 0 filled with arbitrary authored RGB565 + metallic + emissive SurfaceAttr.
    let authored = 0x2a88_1234u32;
    assert_ne!(authored, surface::surface(surface::kind(authored)));
    let attrs = [authored; 64];
    let mut packet = vec![MAGIC, VERSION, 0, 0, 1, 0, 0, 0, 0, 0, 1];
    codec::encode_brick_attrs(0, &attrs, &mut packet);
    apply(&mut s, packet);

    // Edit cell (0,0,0) -> concrete; all 63 untouched neighbors MUST retain exact `authored`.
    let mut delta_pkt = Vec::new();
    let mut scratch = crate::Scratch::new();
    s.mutate(1, 0, &mut scratch, &[1, 1, 0, 1, 0, 0, i32::from(CONCRETE)], &mut delta_pkt)
        .expect("edit 1 cell");
    assert_eq!(s.active[&key].sector.cell(&s.arena, 0, 0), Kind::from(CONCRETE));
    assert_eq!(s.active[&key].sector.attr(&s.arena, 0, 0), surface::surface(Kind::from(CONCRETE)));
    for bit in 1..64 {
        assert_eq!(
            s.active[&key].sector.attr(&s.arena, 0, bit),
            authored,
            "untouched cell bit {bit} lost authored SurfaceAttr after edit"
        );
    }

    // Cover cell (1,0,0) with removable group 7, then retire group 7 (undo) -> authored attr restored!
    let mut cover_pkt = Vec::new();
    s.mutate(2, 7, &mut scratch, &[1, 1, 1, 2, 0, 0, i32::from(WOOD)], &mut cover_pkt)
        .expect("removable cover");
    assert_eq!(s.active[&key].sector.cell(&s.arena, 0, 1), Kind::from(WOOD));
    assert_eq!(s.active[&key].sector.attr(&s.arena, 0, 2), authored);
    let mut retire_pkt = Vec::new();
    s.retire(3, 7, &mut retire_pkt).expect("retire undo");
    for bit in 1..64 {
        assert_eq!(
            s.active[&key].sector.attr(&s.arena, 0, bit),
            authored,
            "cell bit {bit} lost authored SurfaceAttr after removable undo"
        );
    }

    // Evict and re-seed: overlay must restore edited cell AND all 63 untouched authored attrs!
    s.remove(key);
    assert!(!s.active.contains_key(&key));
    seed(&mut s, key, 0);
    assert_eq!(s.active[&key].sector.cell(&s.arena, 0, 0), Kind::from(CONCRETE));
    for bit in 1..64 {
        assert_eq!(
            s.active[&key].sector.attr(&s.arena, 0, bit),
            authored,
            "cell bit {bit} lost authored SurfaceAttr after eviction + re-seed"
        );
    }
}

#[test]
fn phase5_encode_brick_attrs_supports_all_upper_window_glass_swatches() {
    use crate::kinds::{self, BRICK, GLASS};
    let mut s = Store::new(1 << 20);
    let key = Key::default();
    seed(&mut s, key, 0);

    // Every single upper-window glass swatch 242..=255 must produce valid BMD2 in uniform AND mixed bricks.
    for swatch in 242u8..=255u8 {
        let glass_k = kinds::kind(GLASS, swatch);
        let glass_a = surface::surface(glass_k);
        let uniform_attrs = [glass_a; 64];
        let mut pkt = vec![MAGIC, VERSION, 0, 0, 1, 0, 0, 0, 0, 0, 1];
        codec::encode_brick_attrs(0, &uniform_attrs, &mut pkt);
        apply(&mut s, pkt);
        assert_eq!(s.active[&key].sector.attr(&s.arena, 0, 0), glass_a);
        assert_eq!(s.active[&key].sector.cell(&s.arena, 0, 0), glass_k);
    }

    // Mixed brick with custom brick + all 14 upper-window glass swatches + explicit 0x883b40e6 case.
    let mut mixed = [surface::pack_surface(0.71, 0.30, 0.20, BRICK, 0.85, 0.0, 0.0, false, false); 64];
    for (i, swatch) in (242u8..=255u8).enumerate() {
        mixed[i] = surface::surface(kinds::kind(GLASS, swatch));
    }
    mixed[20] = 0x883b_40e6u32;
    let mut pkt = vec![MAGIC, VERSION, 0, 0, 1, 0, 0, 0, 0, 0, 1];
    codec::encode_brick_attrs(1, &mixed, &mut pkt);
    apply(&mut s, pkt);
    for (bit, &expected) in mixed.iter().enumerate() {
        assert_eq!(s.active[&key].sector.attr(&s.arena, 1, bit), expected, "mixed bit {bit}");
    }
}

/// Puts a word list where the maker leaves its last tree, then encodes it as the worker does.
fn encode_tree(tree: &[u32], bounds: [i32; 6], snapshot: u32) -> usize {
    crate::ffi::INSTANCE.with_borrow_mut(|i| i.tree = tree.to_vec());
    let [x0, y0, z0, x1, y1, z1] = bounds;
    ffi::paged_encode(0, 0, 0, 0, tree.len(), snapshot, x0, y0, z0, x1, y1, z1)
}

#[test]
fn a_damaged_maker_tree_is_refused_and_the_next_encode_still_works() {
    let mut cells = vec![0; CELLS];
    for (i, k) in cells.iter_mut().enumerate().take(64) {
        *k = 0x5501 + (i as Kind % 3);
    }
    cells[at(9, 0, 0)] = FINE | 0x110b;
    let mut detail = [[0; 512]; 1];
    detail[0][..65].fill(0x110b);
    detail[0][300] = 0x1103;
    let bank = std::collections::HashMap::from([(at(9, 0, 0) as u32, 0u32)]);
    let mut tree = vec![];
    tree::encode_fine(&cells, &bank, &detail, &mut tree);
    let whole = encode_tree(&tree, [0; 6], 1);
    assert!(whole > 11);
    // Every truncation loses a node, a kind table, a fine pointer or a fine block.
    for n in 2..tree.len() {
        assert_eq!(encode_tree(&tree[..n], [0; 6], 1), 0, "a tree cut to {n} words");
        assert_eq!(ffi::with_packet(|p| p.len()), 0, "a refused tree leaves no half-written packet");
    }
    // And any word may be wrong: the answer may be refused or differ, but never traps.
    for at in 0..tree.len() {
        for bad in [0, 1, 0x3fff_ffff, 0x7fff_ffff, 0xbfff_ffff, u32::MAX] {
            let mut t = tree.clone();
            t[at] = bad;
            encode_tree(&t, [0; 6], 1);
            encode_tree(&t, [0, 0, 0, 64, 64, 64], 0);
        }
    }
    assert_eq!(encode_tree(&tree, [0; 6], 1), whole);
}

#[test]
fn a_fine_mark_without_a_pointer_table_is_refused() {
    // The root, one mid, and one leaf of one cell at 12.
    let leaf = |attr_ref: u32, kind: Kind| {
        let mut tree = vec![1, 0, 4, 0, 1, 0, 8, 0, 1, 0, attr_ref, u32::from(kind)];
        tree.extend([0; 8]);
        tree
    };
    for attr_ref in [0, 1 << 30, (1 << 30) | 12, 2 << 30, 3 << 30, u32::MAX - 1, u32::MAX] {
        assert_ne!(encode_tree(&leaf(attr_ref, 0x110b), [0; 6], 1), 0, "{attr_ref:#x} has no mark to point from");
        // Those two read their kind from the tree itself, the rest from the leaf.
        if attr_ref >> 30 != 1 {
            assert_eq!(encode_tree(&leaf(attr_ref, 0x110b | FINE), [0; 6], 1), 0, "{attr_ref:#x}");
        }
    }
    assert_eq!(encode_tree(&leaf((1 << 30) - 1, 0x110b), [0; 6], 1), 0, "a table past the end");
}

#[test]
fn a_busy_instance_is_an_error_code_not_a_second_borrow() {
    assert_eq!(ffi::paged_open(1 << 20), 1);
    crate::ffi::INSTANCE.with_borrow_mut(|_| {
        assert_eq!(ffi::paged_encode(0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0), 0);
        assert_eq!(ffi::paged_edit(1, 0), Error::Invalid as i32);
        assert_eq!(ffi::paged_stamp_rubble(1), Error::Invalid as i32);
        assert_eq!(ffi::paged_confirm(0), Error::Invalid as i32);
        assert!(ffi::paged_solid_box(0, 0, 0, 1, 4).is_null());
        assert!(ffi::paged_rubble_tile(0, 0, 8192).is_null());
        assert!(crate::rubble_tile(0, 0, 4, 4, 8192, 96, 64).is_null());
        assert_eq!(ffi::paged_predict_blast(1, 0, 0, 0, 4), 0);
        ffi::paged_predict_ack(1);
        assert_eq!(ffi::paged_predict_rollback(0), 0);
    });
    // The store was not lost to the refusal, and the next call is served.
    assert_eq!(ffi::paged_stat(0), surface::PALETTE_WORDS);
    assert!(!ffi::paged_solid_box(0, 8192, 0, 1, 4).is_null());
    assert!(!ffi::paged_rubble_tile(0, 0, 8192).is_null());
}

#[test]
fn addresses_no_slot_holds_read_as_air_and_release_nothing() {
    let mut s = Store::new(1 << 20);
    seed(&mut s, Key::default(), 0x2203);
    apply(&mut s, delta(Key::default(), 5, 3, 0x1207));
    let (used, record) = (s.arena.used, record(&s, Key::default(), 5).to_vec());
    let floor = surface::PALETTE_WORDS as u32;
    let root = s.active[&Key::default()].sector.root;
    // Null, inside the palette, off a slot's start, past the last page, and the top of the range.
    for at in [0, 1, floor - 1, root + 1, floor + (1 << 24), u32::MAX] {
        if at != root + 1 {
            assert!(s.arena.read(at).iter().all(|&w| w == 0), "{at}");
            assert!(s.arena.read(at).len() >= arena::ROOT);
        }
        assert!(!s.arena.last(at));
        assert_eq!(s.arena.table_len(at), 0);
        s.arena.retain(at);
        s.arena.release(at);
    }
    assert_eq!(s.arena.used, used);
    assert_eq!(self::record(&s, Key::default(), 5), record);
    s.remove(Key::default());
    assert_eq!(s.arena.used, 0);
    // A second release of a slot already given back is not a count below nothing.
    s.arena.release(root);
    assert_eq!(s.arena.used, 0);
}

/// What a scratch holds, as a packet of its bricks that hold anything.
fn told(key: Key, s: &crate::Scratch) -> Vec<u32> {
    let (mut tree, mut patch) = (vec![], vec![]);
    tree::encode_fine(&s.cells, &s.fine_of, &s.fine, &mut tree);
    encode_sector(key, &tree, None, true, &mut patch).unwrap();
    (patch[2], patch[3], patch[9]) = (1, 1, 0);
    patch
}

/// A local edit over confirmed cells, in a world of air. Whether every sector took it.
fn local(eye: &mut Confirmed, e: &Edit) -> bool {
    let mut s = crate::Scratch::new();
    s.finer = true;
    eye.apply_edit(e, &mut s, |s, [x, y, z]| s.start(x, y, z, 0)).is_empty()
}

/// A column of temporary support: projected cells that are not damage.
fn supported(eye: &mut Confirmed, y: i32) -> (Store, crate::Scratch) {
    let mut s = Store::new(1 << 20);
    let mut scratch = crate::Scratch::new();
    scratch.finer = true;
    let mut packet = vec![];
    seed(&mut s, Key { y: y >> 6, ..Key::default() }, 0);
    s.mutate(1, 12, &mut scratch, &[1, 1, 0, 4, y, 0, 0x2208], &mut packet).unwrap();
    eye.accept(&packet, &s.damage).unwrap();
    (s, scratch)
}

#[test]
fn a_wide_box_asks_for_damage_as_a_narrow_one_does() {
    let y = 8192;
    let mut eye = Confirmed::default();
    let (mut s, mut scratch) = supported(&mut eye, y);
    let (narrow, wide) = (([0, y, 0], [3, y, 0]), ([-4096, y - 64, -4096], [4096, y + 64, 4096]));
    for (lo, hi) in [narrow, wide] {
        assert!(eye.touches(lo, hi, false));
        assert!(!eye.touches(lo, hi, true), "support is not damage in {lo:?}..{hi:?}");
    }
    // Wide, and through the sector, but past the one projected brick.
    assert!(!eye.touches([-4096, y + 8, -4096], [4096, y + 63, 4096], false));
    let mut packet = vec![];
    s.mutate(2, 0, &mut scratch, &[1, 1, 2, 3, y, 0, 0], &mut packet).unwrap();
    eye.accept(&packet, &s.damage).unwrap();
    for (lo, hi) in [narrow, wide] {
        assert!(eye.touches(lo, hi, true));
    }
    assert!(!eye.touches([-4096, y + 1, -4096], [4096, y + 63, 4096], true));
}

#[test]
fn a_local_fine_edit_changes_projected_cells_as_the_worker_does() {
    let y = 8192;
    let k = 0x330bi32;
    // Each is rows in cells a quarter (tag 3) or an eighth (tag 4) the size, over cells 0..4 of kind 0x2208.
    let rows = |tag: i32, per: i32, cells: std::ops::Range<i32>, ys: std::ops::Range<i32>, kind: i32| {
        let mut w = vec![tag, 0];
        for j in ys {
            for z in 0..per {
                w.extend([cells.start * per, cells.end * per, y * per + j, z, kind]);
            }
        }
        w[1] = (w.len() as i32 - 2) / 5;
        w
    };
    for (what, words) in [
        ("a whole cell cut away", rows(3, 4, 1..2, 0..4, 0)),
        ("a whole cell cut in eighths", rows(4, 8, 1..3, 0..8, 0)),
        ("a notch", rows(3, 4, 0..1, 0..1, 0)),
        ("most of a cell painted", rows(4, 8, 2..3, 0..6, k)),
        ("a cell painted over", rows(3, 4, 0..2, 0..4, k)),
        ("a slab in the air of the brick above", rows(3, 4, 0..4, 4..6, k)),
        ("a slab put there and taken away", [rows(3, 4, 0..4, 4..6, k), rows(3, 4, 0..4, 4..6, 0)].concat()),
        ("rows that run far past the brick", vec![3, 1, i32::MIN, i32::MAX, y * 4, 0, 0]),
        ("an empty row", vec![3, 1, 8, 4, y * 4, 0, 0]),
    ] {
        let mut eye = Confirmed::default();
        let (mut s, mut scratch) = supported(&mut eye, y);
        for e in &crate::read_edits(&words) {
            local(&mut eye, e);
        }
        if what.starts_with("rows that run") {
            // Too long for one intent of the worker. The projected part still changes.
            assert_eq!(eye.get(0, y, 0), Some(0x2208 | FINE), "{what}");
            continue;
        }
        s.mutate(2, 0, &mut scratch, &words, &mut vec![]).unwrap();
        for x in 0..4 {
            for (dy, z) in [(0, 0), (1, 0), (0, 1)] {
                assert_eq!(eye.get(x, y + dy, z), Some(s.kind(x, y + dy, z)), "{what}: cell {x}, {dy}, {z}");
            }
        }
    }
}

#[test]
fn a_confirmed_cell_loses_its_last_fine_cell_to_a_local_edit() {
    let y = 8192;
    // In quarters and in eighths: the worker leaves one fine cell of the first cell, and a local edit takes it.
    for (tag, shift) in [(3, 2), (4, 3)] {
        let per = 1 << shift;
        let mut eye = Confirmed::default();
        let (mut s, mut scratch) = supported(&mut eye, y);
        let mut words = vec![tag, per * per];
        for (j, z) in (0..per).flat_map(|j| (0..per).map(move |z| (j, z))) {
            words.extend([i32::from((j, z) == (0, 0)), per, y * per + j, z, 0]);
        }
        let mut packet = vec![];
        s.mutate(2, 0, &mut scratch, &words, &mut packet).unwrap();
        eye.accept(&packet, &s.damage).unwrap();
        assert_eq!(eye.get(0, y, 0), Some(0x2208 | FINE));
        let cut = |x0: i32, x1: i32| Edit::Fine(vec![Run { x0, x1, y: y * per, z: 0, kind: 0 }], shift);
        local(&mut eye, &cut(1, per));
        assert_eq!(eye.get(0, y, 0), Some(0x2208 | FINE), "the one left is not in that row");
        local(&mut eye, &cut(0, 1));
        assert_eq!(eye.get(0, y, 0), Some(0), "no phantom of the last fine cell");
        assert_eq!(eye.get(1, y, 0), Some(0x2208));
    }
    // No such size of cell: refused, as a sector refuses it.
    let mut eye = Confirmed::default();
    supported(&mut eye, y);
    for shift in [0, 1, 4, 32, u32::MAX] {
        local(&mut eye, &Edit::Fine(vec![Run { x0: i32::MIN, x1: i32::MAX, y, z: 0, kind: 0 }], shift));
    }
    assert_eq!(eye.get(1, y, 0), Some(0x2208));
}

/// Trim answers with what physics has there, and what it is drawn as is kept for the edits that cut it (#3126).
#[test]
fn a_cell_of_trim_answers_as_physics_does_and_keeps_its_fine_cells() {
    let y = 8192;
    let (glass, wood) = (0x0f0b, 0x220a);
    let key = Key { y: y >> 6, ..Key::default() };
    let mut s = crate::Scratch::new();
    s.finer = true;
    s.start(key.x, key.y, key.z, 0);
    // A strip of wood in each of three cells, and a whole cell of it.
    let strip = |x: i32| Run { x0: x * 4, x1: x * 4 + 4, y: y * 4, z: 0, kind: wood };
    crate::apply_l0(&mut s, &Edit::Fine((0..3).map(strip).collect(), 2));
    crate::apply_l0(&mut s, &Edit::Rows(vec![Run { x0: 3, x1: 4, y, z: 0, kind: wood }]));
    let packet = told(key, &s);
    let side = |words: &[u32]| [&[0, 0], words].concat();
    let trim = confirmed::TRIM;
    for bad in [
        vec![trim],
        vec![trim, 0],
        vec![trim, 1],
        vec![trim, 1, 0, 1, 0],
        vec![trim, 1, 0, 1, 0, 1 << 16],
        vec![trim, 1, 0, 0, 0],
        vec![trim, 1, 1, 1, 0, 0],
        vec![trim, 1, 0, 1 << 3, 0, 0],
        vec![trim, 1, 0, 1, 0, FINE.into()],
        vec![trim, 1, 0, 1, 0, 0, 0],
        vec![trim, 2, 0, 1, 0, 0, 0, 2, 0, 0],
    ] {
        assert_eq!(Confirmed::default().accept(&packet, &side(&bad)), Err(Error::Invalid), "{bad:?}");
    }
    let told = |eye: &mut Confirmed| {
        // Air behind the first, glass behind the second. The third is a piece somebody made.
        eye.accept(&packet, &side(&[trim, 1, 0, 0b11, 0, u32::from(glass) << 16])).unwrap();
        assert_eq!([0, 1, 2, 3].map(|x| eye.get(x, y, 0)), [0, glass, wood | FINE, wood].map(Some));
    };
    let cut = |x0: i32, x1: i32| Edit::Fine(vec![Run { x0, x1, y: y * 4, z: 0, kind: 0 }], 2);
    let mut eye = Confirmed::default();
    told(&mut eye);
    // A cut in the third leaves the trim as it was. One in the first makes it a piece of its own, and then takes it.
    local(&mut eye, &cut(8, 9));
    assert_eq!([0, 1, 2].map(|x| eye.get(x, y, 0)), [0, glass, wood | FINE].map(Some));
    local(&mut eye, &cut(0, 1));
    assert_eq!([0, 1].map(|x| eye.get(x, y, 0)), [wood | FINE, glass].map(Some));
    local(&mut eye, &cut(1, 4));
    assert_eq!(eye.get(0, y, 0), Some(0));
    // A whole cell written over trim is that cell, and no finer edit beside it brings the trim back.
    local(&mut eye, &Edit::Rows(vec![Run { x0: 1, x1: 2, y, z: 0, kind: 0 }]));
    local(&mut eye, &cut(9, 10));
    assert_eq!(eye.get(1, y, 0), Some(0));
    // A blast takes the pane by its own material.
    let mut eye = Confirmed::default();
    told(&mut eye);
    local(&mut eye, &Edit::Ball { centre: [1, y + 5, 0], radius: 2, kind: 0 });
    assert_eq!(eye.get(1, y, 0), Some(0));
    assert_eq!(eye.get(3, y, 0), Some(wood));
}

#[test]
fn confirmed_cells_refuse_the_fine_edits_their_sector_refuses() {
    use crate::scratch::FINE_BLOCKS;
    // One fine cell in each of the cells of whole layers, and a cell of many kinds, the biggest block there is.
    let dots = |layers: &[i32]| layers.iter().flat_map(|&y| (0..4096).map(move |i| Run { x0: i % 64 * 8, x1: i % 64 * 8 + 1, y: y * 8, z: i / 64 * 8, kind: 0x0509 })).collect::<Vec<_>>();
    let noise = |cells: std::ops::Range<i32>| {
        cells
            .flat_map(|c| (0..512).map(move |i| (c, i)))
            .map(|(c, i)| Run { x0: c % 64 * 8 + i % 8, x1: c % 64 * 8 + i % 8 + 1, y: c / 4096 * 8 + i / 64, z: c / 64 % 64 * 8 + i / 8 % 8, kind: 0x0109 + ((i % 7) << 8) as Kind })
            .collect::<Vec<_>>()
    };
    let row = |x1: i32, y: i32, kind: Kind| Run { x0: 0, x1, y, z: 0, kind };
    let full = dots(&[0, 1, 2, 4]);
    assert_eq!(full.len(), FINE_BLOCKS);
    for (what, base, edit, taken) in [
        ("one block more than a sector holds", full.clone(), vec![row(1, 24, 0x0509)], false),
        ("one more and one less, refused whole", full.clone(), vec![row(1, 0, 0), row(2, 24, 0x0509), row(10, 24, 0x0509)], false),
        ("a block given back and one taken", full.clone(), vec![row(1, 0, 0), row(1, 24, 0x0509)], true),
        ("more air cut than a sector may reach, and one cell", dots(&[0]), [dots(&[1, 2, 3, 4, 5]).into_iter().map(|r| Run { kind: 0, ..r }).collect(), vec![row(1, 0, 0)]].concat(), true),
        ("more cells than one edit may reach", dots(&[0]), dots(&[1, 2, 3, 4, 5]), false),
        ("more words than a tree holds", noise(0..1300), noise(1300..1500), false),
        ("as many as it holds", noise(0..1300), noise(1300..1301), true),
    ] {
        let mut truth = crate::Scratch::new();
        truth.finer = true;
        truth.start(0, 0, 0, 0);
        assert!(truth.sector_fine_runs(&base, 3), "{what}");
        // A mark on every brick of the two lowest rows, so that their air is confirmed too.
        for id in (0..4096).filter(|&id| codec::brick_xyz(id)[1] < 2) {
            let i = mutation::index(id, 63);
            if truth.cells[i] == 0 {
                truth.cells[i] = 0x2208;
            }
        }
        let patch = told(Key::default(), &truth);
        let mut eye = Confirmed::default();
        eye.accept(&patch, &vec![0; patch[10] as usize * 2]).unwrap();
        assert_eq!(truth.sector_fine_runs(&edit, 3), taken, "{what}");
        assert_eq!(local(&mut eye, &Edit::Fine(edit, 3)), taken, "{what}");
        for (y, z, x) in (0..8).flat_map(|y| (0..64).flat_map(move |z| (0..64).map(move |x| (y, z, x)))) {
            assert_eq!(eye.get(x, y, z), Some(truth.cells[at(x as usize, y as usize, z as usize)]), "{what}: {x}, {y}, {z}");
        }
    }
}

#[test]
fn the_solver_takes_a_fine_edit_over_a_confirmed_cell_only_where_it_takes_one_elsewhere() {
    let y = 8192;
    let mut eye = Confirmed::default();
    let (s, _) = supported(&mut eye, y);
    let mut patch = vec![];
    s.active[&Key { y: y >> 6, ..Key::default() }].sector.snapshot(&s.arena, Key { y: y >> 6, ..Key::default() }, &mut patch).unwrap();
    patch[9] = 0;
    (patch[2], patch[3]) = (1, 1);
    let gone = Edit::Fine((0..16).map(|i| Run { x0: 0, x1: 4, y: y * 4 + i / 4, z: i % 4, kind: 0 }).collect(), 2);
    for finer in [false, true] {
        // The same cells, once as the worker confirmed them and once as an edit of this solver's own list.
        let (mut told, mut own) = (crate::bodies::Bodies::new(), crate::bodies::Bodies::new());
        (told.ground.scratch.finer, own.ground.scratch.finer) = (finer, finer);
        told.ground.confirm(&patch, &[0, 0]).unwrap();
        own.ground.push(Edit::Runs(vec![Run { x0: 0, x1: 4, y, z: 0, kind: 0x2208 }]), false, None);
        for g in [&mut told.ground, &mut own.ground] {
            g.push(gone.clone(), false, None);
        }
        for x in 0..4 {
            assert_eq!(told.ground.kind(x, y, 0), own.ground.kind(x, y, 0), "finer {finer}, cell {x}");
        }
        assert_eq!(told.ground.kind(0, y, 0), if finer { 0 } else { 0x2208 });
    }
}

#[test]
fn a_fine_edit_a_full_sector_refused_takes_none_of_its_room_from_the_next() {
    use crate::scratch::FINE_BLOCKS;
    // High in the air, so the confirmed cells and the edits are all there is.
    let key = Key { y: 128, ..Key::default() };
    let dot = |i: i32, y: i32, kind: Kind| Run { x0: i % 64 * 8, x1: i % 64 * 8 + 1, y: (8192 + y) * 8, z: i / 64 * 8, kind };
    let mut truth = crate::Scratch::new();
    truth.finer = true;
    truth.start(0, key.y, 0, 0);
    let full: Vec<_> = [0, 1, 2, 4].into_iter().flat_map(|y| (0..4096).map(move |i| dot(i, y, 0x0509))).collect();
    assert_eq!(full.len(), FINE_BLOCKS);
    assert!(truth.sector_fine_runs(&full, 3));
    let patch = told(key, &truth);
    let mut b = crate::bodies::Bodies::new();
    b.ground.scratch.finer = true;
    b.ground.confirm(&patch, &vec![0; patch[10] as usize * 2]).unwrap();
    for (what, rows, taken) in [
        ("over a confirmed brick and one that is not", vec![dot(0, 3, 0x0509), dot(0, 8, 0x0509)], false),
        ("over no confirmed brick", vec![dot(9, 8, 0x0509)], false),
        ("one for one, with the sector still full", vec![dot(0, 0, 0), dot(0, 3, 0x0509)], true),
        ("into the brick that is not confirmed", vec![dot(1, 0, 0), dot(0, 8, 0x0509)], true),
        ("and full again", vec![dot(5, 8, 0x0509)], false),
        ("one for one between the two", vec![dot(0, 8, 0), dot(1, 0, 0x0509)], true),
    ] {
        assert_eq!(truth.sector_fine_runs(&rows, 3), taken, "{what}");
        b.ground.push(Edit::Fine(rows, 3), false, None);
        // As it stands, and made again from nothing but the edits and the confirmed cells.
        for again in [false, true] {
            if again {
                b.ground.forget_all();
            }
            for (y, z, x) in (0..12).flat_map(|y| (0..2).flat_map(move |z| (0..12).map(move |x| (y, z, x)))) {
                let want = truth.cells[at(x as usize, y as usize, z as usize)];
                assert_eq!(b.ground.kind(x, 8192 + y, z), want, "{what}, again {again}: {x}, {y}, {z}");
            }
        }
    }
}

#[test]
fn direct_maker_matches_tree_handoff() {
    let key = Key { x: -7, y: 2, z: 5, level: 1 };
    let mut s = crate::scratch::Scratch::new();
    let mut out = vec![123];
    assert_eq!(direct::encode(key, &[], None, &mut out), Err(Error::Invalid));
    assert!(out.is_empty());
    for seed in 0..12 {
        for (i, k) in s.cells.iter_mut().enumerate() {
            let h = crate::hash::hash(i as i32, 0, seed);
            *k = match seed {
                0 => 0,
                1 => 0x5503,
                2 => if i == CELLS - 1 { 9 } else { 0 },
                3 => if i < CELLS / 2 { 0xff0b } else { 0x5503 },
                _ if h & 255 < (seed - 4) * 32 => 0,
                _ => (h as Kind & 0xff00) | (1 + (h % 15) as Kind) | ((h >> 16) as Kind & (CHARGED | POLISHED)),
            };
        }
        if seed == 11 {
            s.fine.push([0x550b; 512]);
            s.fine.push(std::array::from_fn(|i| if i % 3 == 0 { 0 } else { 1 + (i % 15) as Kind }));
            for (i, b) in [(0, 0), (1, 1), (CELLS - 1, 1)] {
                s.cells[i] = 0xfe0b | FINE | POLISHED;
                s.fine_of.insert(i as u32, b);
            }
        }
        let mut tree = vec![];
        let mut expected = vec![];
        match tree::encode_fine(&s.cells, &s.fine_of, &s.fine, &mut tree) {
            tree::Whole::Empty => {}
            tree::Whole::Uniform(k) => expected.push(k.into()),
            tree::Whole::Tree(_) => encode_sector(key, &tree, None, true, &mut expected).unwrap(),
        }
        for _ in 0..2 {
            direct::encode(key, &s.cells, Some(&s), &mut out).unwrap();
            assert_eq!(out.len(), expected.len(), "seed {seed}");
            assert_eq!(out.iter().zip(&expected).position(|(a, b)| a != b), None, "seed {seed}");
        }
    }
}

/// A house's quarter cells are kept in blocks of 64 for the maker (`quarter_compact`), in blocks of 512 elsewhere. The
/// packet a page is sent must not tell which: a writer that knew only the second sent every moulding, sash and shelf of
/// the city as a whole 10 cm cell.
#[test]
fn a_houses_quarter_cells_are_in_the_packet_however_they_are_kept() {
    let key = Key { x: 0, y: 0, z: 0, level: 0 };
    let blocks: Vec<(u32, [Kind; 64])> = (0..40).map(|n: u32| {
        let q = std::array::from_fn(|i| match n % 3 {
            0 => if i % 16 < 4 { 0x5503 } else { 0 },
            1 => if i < 32 { 0x5503 } else { 0x2208 },
            _ => if (i as u32 + n).is_multiple_of(5) { 0 } else { 0x1107 },
        });
        (at(3 + n as usize, 9, 20) as u32, q)
    }).collect();
    let packet = |compact| {
        let mut s = crate::scratch::Scratch::new();
        (s.finer, s.quarter_compact) = (true, compact);
        s.start(0, 0, 0, 0);
        assert!(s.sector_quarter_blocks(&blocks));
        let mut out = vec![];
        direct::encode(key, &s.cells, Some(&s), &mut out).unwrap();
        (out, s)
    };
    let ((kept, whole), (compact, small)) = (packet(false), packet(true));
    assert!(kept == compact, "{} words of large blocks, {} of small ones", kept.len(), compact.len());
    let mut bare = vec![];
    direct::encode(key, &small.cells, None, &mut bare).unwrap();
    assert!(compact.len() > bare.len() + 40 * 3, "{} words with quarter cells, {} without", compact.len(), bare.len());
    let (a, b) = (image_of(&whole), image_of(&small));
    assert_eq!((0..4096).find(|&id| a[id] != b[id]), None, "a brick as an edit reads it");
}

#[test]
fn direct_maker_rejects_bad_levels_before_generation_and_never_stages_a_tree() {
    for (x, level, fine) in [(0, 16, 0), (0, 1, 32), (i32::MIN, 0, 0)] {
        assert_eq!(ffi::paged_make_sector(x, 0, 0, level, fine), -1);
    }
    crate::ffi::instance((), |i| i.tree = vec![123]);
    assert!(ffi::paged_make_sector(0, 0, 0, 0, 0) >= 0);
    assert!(ffi::paged_make_sector(-1, 0, 0, 0, 1) >= 0);
    crate::ffi::instance((), |i| assert_eq!(i.tree, [123]));
}

#[test]
fn overlapping_runs_cover_preserves_exact_ownership_on_unsorted_large_runs() {
    let mut s = Store::new(8 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let y0 = 8192;
    let key0 = Key { x: 0, y: y0 >> 6, z: 0, level: 0 };
    seed(&mut s, key0, 0x1107);
    // Group 17 paints a dense checkerboard of single-cell runs across 16x16x16.
    let mut g17 = vec![1, 0];
    let mut n17 = 0;
    for y in (0..16).rev() {
        for z in 0..16 {
            for x in (0..16).step_by(2) {
                g17.extend_from_slice(&[x, x + 1, y0 + y, z, 0x2208]);
                n17 += 1;
            }
        }
    }
    g17[1] = n17;
    s.mutate(1, 17, &mut scratch, &g17, &mut packet).unwrap();
    // Group 18 overlaps half of group 17's cells and adds new cells in the same bricks,
    // intentionally unsorted in y and z to prove `fill_written_masks` handles arbitrary run order.
    let mut g18 = vec![1, 0];
    let mut n18 = 0;
    for y in (0..16).rev() {
        for z in (0..16).rev() {
            for x in (0..16).step_by(4) {
                g18.extend_from_slice(&[x, x + 2, y0 + y, z, 0x4409]);
                n18 += 1;
            }
        }
    }
    g18[1] = n18;
    s.mutate(2, 18, &mut scratch, &g18, &mut packet).unwrap();
    for y in 0..16 {
        for z in 0..16 {
            for x in 0..16 {
                let want = if x % 4 < 2 { 0x4409 } else if x % 2 == 0 { 0x2208 } else { 0x1107 };
                assert_eq!(s.kind(x, y0 + y, z), want, "both active at ({x},{y},{z})");
            }
        }
    }
    // Retiring group 17 must keep group 18's overlapping cells and restore group 17's exclusive cells.
    s.retire(3, 17, &mut packet).unwrap();
    for y in 0..16 {
        for z in 0..16 {
            for x in 0..16 {
                let want = if x % 4 < 2 { 0x4409 } else { 0x1107 };
                assert_eq!(s.kind(x, y0 + y, z), want, "after retiring 17 at ({x},{y},{z})");
            }
        }
    }
    // Retiring group 18 must restore everything to the seeded base and empty the removable table.
    s.retire(4, 18, &mut packet).unwrap();
    while !s.pending.is_empty() {
        s.advance(1).unwrap();
    }
    for y in 0..16 {
        for z in 0..16 {
            for x in 0..16 {
                assert_eq!(s.kind(x, y0 + y, z), 0x1107, "after retiring 18 at ({x},{y},{z})");
            }
        }
    }
    assert_eq!(s.overlay.bricks, 0);
}

#[test]
fn cold_l0_mutation_prefilters_l1_identically_to_resident_l0() {
    let mut cold = Store::new(8 << 20);
    let mut warm = Store::new(8 << 20);
    let mut scratch = crate::Scratch::new();
    let mut p_cold = vec![];
    let mut p_warm = vec![];
    let y0 = 0;
    let key0 = Key { x: 0, y: 0, z: 0, level: 0 };
    let key1 = Key { x: 0, y: 0, z: 0, level: 1 };
    // Seed warm's L0 and both stores' L1 from the exact same `crate::fill()` base.
    crate::fill(&mut scratch, key0.x, key0.y, key0.z, 0, &[]);
    let p0 = snapshot(key0, &scratch.cells);
    apply(&mut warm, p0);

    crate::fill(&mut scratch, key1.x, key1.y, key1.z, 1, &[]);
    let p1 = snapshot(key1, &scratch.cells);
    apply(&mut cold, p1.clone());
    apply(&mut warm, p1);

    // Apply an identical multi-brick run edit (both solid fills and air carves) to cold vs warm L0.
    let mut edit = vec![1, 0];
    let mut count = 0;
    for y in 16..28 {
        for z in 10..26 {
            let kind = if (y + z) % 3 == 0 { 0 } else { 0x6609 };
            edit.extend_from_slice(&[8, 24, y0 + y, z, kind]);
            count += 1;
        }
    }
    edit[1] = count;
    cold.mutate(1, 11, &mut scratch, &edit, &mut p_cold).unwrap();
    warm.mutate(1, 11, &mut scratch, &edit, &mut p_warm).unwrap();

    for y in 0..32 {
        for z in 0..32 {
            for x in 0..32 {
                assert_eq!(
                    get(&cold, key1, [x, y, z]),
                    get(&warm, key1, [x, y, z]),
                    "cold vs warm L1 mismatch at ({x},{y},{z})",
                );
            }
        }
    }
}

#[test]
fn overlapping_runs_cover_handles_i32_max_positive_sector_boundary_without_overflow() {
    let mut s = Store::new(4 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let x = i32::MAX - 1; // 2_147_483_646: sector origin + 64 would overflow i32
    let y = 8192;
    let key = |level| Key { x: x >> (6 + level), y: y >> (6 + level), z: 0, level };
    for l in 0..=2 {
        seed(&mut s, key(l), 0x1107);
    }
    let row = |kind| [1, 1, x, x + 1, y, 0, kind];
    s.mutate(1, 17, &mut scratch, &row(0x2208), &mut packet).unwrap();
    s.mutate(2, 18, &mut scratch, &row(0x4409), &mut packet).unwrap();
    assert_eq!(s.kind(x, y, 0), 0x4409);
    s.retire(3, 17, &mut packet).unwrap();
    assert_eq!(s.kind(x, y, 0), 0x4409, "retiring group 17 must keep group 18 at i32::MAX - 1");
    s.retire(4, 18, &mut packet).unwrap();
    assert_eq!(s.kind(x, y, 0), 0x1107, "retiring group 18 must restore base at i32::MAX - 1");
}

fn image_of(s: &crate::Scratch) -> Vec<mutation::Image> {
    (0..4096).map(|id| mutation::Image::read(s, id)).collect()
}

#[test]
fn a_remembered_sector_is_the_one_the_survey_gives() {
    let (mut kept, mut fresh) = (crate::Scratch::new(), crate::Scratch::new());
    for finer in [false, true] {
        kept.finer = finer;
        fresh.finer = finer;
        let mut filled = 0;
        for (x, y, z, level) in [(0, 4, 28, 0), (1, 4, 28, 0), (0, 5, 29, 0), (0, 2, 14, 1), (0, 1, 7, 2), (0, 90, 0, 0)] {
            let key = Key { x, y, z, level };
            crate::fill(&mut fresh, x, y, z, level, &[]);
            let truth = image_of(&fresh);
            filled += truth.iter().filter(|i| i.cells != [0; 64]).count();
            pristine::fill(&mut kept, key);
            // What an edit left in the scratch must not reach the next sector.
            kept.cells.fill(0x2203);
            pristine::fill(&mut kept, key);
            assert!(image_of(&kept) == truth, "{key:?} differs from its survey");
            assert_eq!((kept.low, kept.lod, kept.refused), (fresh.low, fresh.lod, fresh.refused));
        }
        assert!(filled > 1000, "the sectors compared are nearly empty");
    }
}

// The owner's report (#2443): a burning tower writes to each sector ten times a second. Working its survey out again for
// every write took 5 to 15 ms a sector, and the queue outgrew the worker until rockets stopped showing.
#[test]
fn writes_to_one_cold_sector_ask_the_survey_once_until_it_changes() {
    let builds = crate::bodies::stats::sector_builds;
    let mut store = Store::new(4 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let row = |i: i32| [1, 1, i % 60, i % 60 + 1, 300 + i / 60, 1820, 0x5508];
    let before = builds();
    for i in 0..200 {
        store.mutate(i as u32 + 1, 0, &mut scratch, &row(i), &mut packet).unwrap();
    }
    let asked = builds().wrapping_sub(before);
    assert!(asked <= 2, "200 writes to one or two sectors worked the survey out {asked} times");
    assert_eq!(store.kind(5, 300, 1820), 0x5508);
    // New ground under the same sector: the old answer must go.
    crate::bay::bump_public_gen();
    let before = builds();
    store.mutate(201, 0, &mut scratch, &row(200), &mut packet).unwrap();
    assert_ne!(builds(), before, "a changed survey was answered from memory");
}

#[test]
fn a_rubble_floor_follows_writes_and_a_changed_survey() {
    crate::podium::set(true);
    let mut store = Store::new(4 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    let (x0, z0) = (-68, 1692);
    let ground = crate::ground_at(60, 1820);
    let from = ground + 8;
    let tile = |store: &Store| {
        let mut out = vec![from as f32; 64 * 64];
        store.patch_floor(x0, z0, from, &mut out);
        out
    };
    let at = (32 * 64 + 32) as usize;
    // A shallow pit, then a deeper one: the second look must not answer with the first's cells.
    for (intent, depth) in [(1, 6), (2, 20)] {
        let pit = [5, 1, 52, 68, ground - depth, ground + 1, 1812, 1828, 0];
        store.mutate(intent, 0, &mut scratch, &pit, &mut packet).unwrap();
        for _ in 0..2 {
            assert_eq!(tile(&store)[at], (ground - depth) as f32, "pit {depth} cells deep");
        }
    }
    let lay = [1, 1, 52, 68, ground - 10, 1820, 0x5518];
    store.mutate(3, 0, &mut scratch, &lay, &mut packet).unwrap();
    assert_eq!(tile(&store)[at], (ground - 9) as f32, "rubble laid in the pit");
    // Emptied past every written cell, the floor is the survey's, which is asked again once it changes.
    let shaft = [5, 1, 52, 68, ground - 40, ground + 1, 1812, 1828, 0];
    store.mutate(4, 0, &mut scratch, &shaft, &mut packet).unwrap();
    let deep = tile(&store)[at];
    assert!(deep <= (ground - 40) as f32, "the shaft's floor is at {deep}");
    crate::bay::bump_public_gen();
    assert_eq!(tile(&store)[at], deep);
    crate::podium::set(false);
}

#[test]
fn remembered_sectors_stay_inside_the_devices_share() {
    pristine::open(1 << 20);
    let mut s = crate::Scratch::new();
    for i in 0..800 {
        pristine::fill(&mut s, Key { x: i % 20, y: 4, z: i / 20, level: 0 });
        let (_, bytes, most) = pristine::kept();
        assert!(bytes <= most, "{bytes} bytes kept, {most} allowed");
    }
    let (sectors, _, most) = pristine::kept();
    assert_eq!(most, 4 << 20);
    assert!((1..800).contains(&sectors), "{sectors} sectors kept: none was let go");
    // A desktop's arena keeps more, and never past its own ceiling.
    pristine::open(1 << 28);
    assert_eq!(pristine::kept(), (0, 0, 24 << 20));
}

#[test]
fn a_remembered_sector_goes_when_the_origin_or_the_source_changes() {
    let mut s = crate::Scratch::new();
    let key = Key { x: 0, y: 4, z: 28, level: 0 };
    let mut asked = |why: &str| {
        let before = crate::bodies::stats::sector_builds();
        pristine::fill(&mut s, key);
        pristine::fill(&mut s, key);
        assert_eq!(crate::bodies::stats::sector_builds().wrapping_sub(before), 1, "{why}");
    };
    asked("the first ask");
    crate::world_source::set_origin(300, 37, 300);
    asked("a new origin");
    // Unlike `set_origin`, this leaves the pack generation as it is.
    let packs = crate::bay::pack_gen();
    crate::world_source::reset();
    assert_eq!(crate::bay::pack_gen(), packs);
    asked("the origin put back");
    crate::podium::set(true);
    asked("the podium");
    crate::podium::set(false);
    asked("the town again");
}

fn load_test_bay_building() -> crate::bodies::tests::streaming::BayClearGuard {
    let guard = crate::bodies::tests::streaming::BayClearGuard;
    crate::podium::set(false);
    crate::bay::clear();
    crate::bay::begin();
    let bytes = crate::bodies::tests::streaming::make_test_bay_pack(10, 20, Some(([120, 120, 260, 260], 180)));
    let ptr = crate::bay::room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();
    assert!(crate::bay::on());
    guard
}

#[test]
fn partial_bay_columns_match_full_fill_and_serve_coarse_reads() {
    let _bay = load_test_bay_building();
    pristine::open(16 << 20);
    let (mut partial, mut full) = (crate::Scratch::new(), crate::Scratch::new());
    for finer in [false, true] {
        partial.finer = finer;
        full.finer = finer;
        for sy in [0, 1, 2] {
            let key = Key { x: 2, y: sy, z: 2, level: 0 };
            crate::fill(&mut full, key.x, key.y, key.z, 0, &[]);
            let truth = image_of(&full);
            let mut set_a = [0u64; 4];
            let mut set_b = [0u64; 4];
            for &(bx, bz) in &[(0usize, 0usize), (1, 1), (4, 5), (15, 14)] {
                let col = bz * 16 + bx;
                set_a[col >> 6] |= 1u64 << (col & 63);
            }
            for &(bx, bz) in &[(2usize, 3usize), (7, 8), (12, 12)] {
                let col = bz * 16 + bx;
                set_b[col >> 6] |= 1u64 << (col & 63);
            }
            pristine::with_sector_columns(&mut partial, key, set_a, |kept, s| {
                s.start_raw(key.x, key.y, key.z, 0);
                for &(bx, bz) in &[(0usize, 0usize), (1, 1), (4, 5), (15, 14)] {
                    for by in 0..16 {
                        let id = brick_id([bx, by, bz]);
                        let img = kept.load_brick(s, id);
                        assert!(img == truth[id], "finer={finer} sy={sy} set_a brick ({bx},{by},{bz}) mismatch");
                        if let Some(cells) = kept.coarse_brick_cells(id) {
                            for ln in 0..64 {
                                let [px, py, pz] = codec::xyz(ln);
                                let wx = key.x * 64 + (bx * 4 + px) as i32;
                                let wy = key.y * 64 + (by * 4 + py) as i32;
                                let wz = key.z * 64 + (bz * 4 + pz) as i32;
                                assert_eq!(cells[ln], crate::bay::kind_single(wx, wy, wz), "coarse_brick_cells mismatch at ({wx},{wy},{wz})");
                                assert_eq!(kept.coarse_cell(id, ln), Some(cells[ln]));
                            }
                        }
                    }
                }
            });
            // Incremental second column batch reuses the existing sparse sector and matches full fill.
            pristine::with_sector_columns(&mut partial, key, set_b, |kept, s| {
                s.start_raw(key.x, key.y, key.z, 0);
                for &(bx, bz) in &[(0usize, 0usize), (2, 3), (7, 8), (12, 12)] {
                    for by in 0..16 {
                        let id = brick_id([bx, by, bz]);
                        let img = kept.load_brick(s, id);
                        assert!(img == truth[id], "finer={finer} sy={sy} set_b brick ({bx},{by},{bz}) mismatch");
                    }
                }
            });
        }
    }
    for y in [18, 20, 21, 50, 120, 179, 185] {
        for z in [115, 120, 140, 259, 270] {
            for x in [115, 120, 140, 259, 270] {
                assert_eq!(
                    crate::bay::kind_single_paged(x, y, z),
                    crate::bay::kind_single(x, y, z),
                    "kind_single_paged mismatch at ({x},{y},{z})",
                );
            }
        }
    }
}

#[test]
fn rubble_floor_cache_and_solid_box_match_direct_sampling_across_edits_and_retire() {
    let _bay = load_test_bay_building();
    pristine::open(16 << 20);
    let mut store = Store::new(8 << 20);
    let mut scratch = crate::Scratch::new();
    scratch.finer = true;
    let mut packet = vec![];
    let mut cols = vec![];

    let check_floor = |store: &Store, cols: &mut Vec<crate::RubbleCol>, x0: i32, z0: i32, from: i32, label: &str| {
        let mut cached = vec![0.0f32; 4096];
        store.rubble_floor_cached(x0, z0, from, cols, &mut cached);
        let mut fresh = [0.0f32; 4096];
        crate::ffi::rubble_tile_base(x0, z0, from, cols, &mut fresh);
        store.patch_floor(x0, z0, from, &mut fresh);
        assert_eq!(cached.as_slice(), fresh.as_slice(), "rubble_floor_cached mismatch: {label}");
    };
    let check_solid_box = |store: &Store, ox: i32, oy: i32, oz: i32, label: &str| {
        let mut box_out = vec![];
        store.fill_solid_box(ox, oy, oz, 2, 16, &mut box_out);
        for y in 0..16 {
            for z in 0..16 {
                for x in 0..16 {
                    let want = u8::from(store.kind(ox + x * 2, oy + y * 2, oz + z * 2) != 0);
                    assert_eq!(box_out[x as usize + 16 * (z as usize + 16 * y as usize)], want, "solid_box mismatch ({x},{y},{z}): {label}");
                }
            }
        }
    };

    check_floor(&store, &mut cols, 64, 64, 120, "pristine");
    check_solid_box(&store, 112, 96, 112, "pristine");

    // Blast into the building wall.
    let blast = [0, 124, 108, 124, 12, 0];
    store.mutate(1, 0, &mut scratch, &blast, &mut packet).unwrap();
    check_floor(&store, &mut cols, 64, 64, 120, "after blast phase (0,0)");
    check_floor(&store, &mut cols, 65, 66, 122, "after blast phase (1,2) shifted from");
    check_solid_box(&store, 112, 96, 112, "after blast");

    // Multi-sector run edit with >128 runs across 4 sectors to exercise per-sector run bucketing and octant cascade.
    let mut big_runs = vec![1, 0];
    let mut n = 0;
    for y in 56..72 {
        for z in 120..136 {
            big_runs.extend_from_slice(&[120, 140, y, z, if (y + z) & 1 == 0 { 0 } else { 0x5508 }]);
            n += 1;
        }
    }
    assert!(n > 128);
    big_runs[1] = n;
    store.mutate(2, 0, &mut scratch, &big_runs, &mut packet).unwrap();
    check_floor(&store, &mut cols, 64, 64, 120, "after multi-sector runs");
    check_floor(&store, &mut cols, 65, 66, 122, "after multi-sector runs phase (1,2)");
    check_solid_box(&store, 112, 52, 112, "after multi-sector runs");

    // Temporary edit + retirement must invalidate cached floor state and restore pre-temporary heights.
    let temp = [5, 1, 124, 140, 100, 120, 124, 140, 0x3307];
    store.mutate(3, 7, &mut scratch, &temp, &mut packet).unwrap();
    check_floor(&store, &mut cols, 64, 64, 120, "after temporary fill");
    store.retire(4, 7, &mut packet).unwrap();
    check_floor(&store, &mut cols, 64, 64, 120, "after temporary retire");
    check_solid_box(&store, 112, 96, 112, "after temporary retire");
}

#[test]
fn blast_sphere_pruning_matches_full_cube_and_skips_unreachable_corners() {
    let _bay = load_test_bay_building();
    pristine::open(16 << 20);
    let mut store = Store::new(8 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];
    // Blast centered on the 8-sector corner (128, 64, 128) inside the building [120..260]^2.
    let centre = [128, 64, 128];
    let blast = [0, centre[0], centre[1], centre[2], 12, 0];
    store.mutate(1, 0, &mut scratch, &blast, &mut packet).unwrap();
    // Compare every cell across the 8 touched sectors against direct `crate::fill` with the same blast edit.
    let edits = crate::read_edits(&blast);
    let mut truth = crate::Scratch::new();
    for sy in 0..=1 {
        for sz in 1..=2 {
            for sx in 1..=2 {
                crate::fill(&mut truth, sx, sy, sz, 0, &edits);
                for ly in (0..64).step_by(2) {
                    for lz in (0..64).step_by(2) {
                        for lx in (0..64).step_by(2) {
                            let got = store.kind(sx * 64 + lx, sy * 64 + ly, sz * 64 + lz);
                            let want = truth.cells[crate::tree::at(lx as usize, ly as usize, lz as usize)];
                            assert_eq!(got, want, "sphere-pruned blast mismatch at ({},{},{})", sx * 64 + lx, sy * 64 + ly, sz * 64 + lz);
                        }
                    }
                }
            }
        }
    }
    // Brick (0, 0, 0) of sector (1, 0, 1) is > 80 cells from (128, 64, 128), far past max blast reach.
    assert!(
        store.overlay.sectors.get(&Key { x: 1, y: 0, z: 1, level: 0 }).is_none_or(|b| !b.contains_key(&0)),
        "out-of-sphere corner brick should not be dirtied",
    );
}

/// Builds a fine `BAY1` pack with one Victorian residential building carrying a fire escape
/// (`detail = 2 | 32`) and bracketed cornice for Contract S paged-edit verification (#2647).
fn make_ironwork_bay_pack(ox: i32, oz: i32) -> Vec<u8> {
    use crate::kinds::{PLASTER, WHITE, grey, kind};
    const NONE: i16 = i16::MIN;
    const ROAD: u8 = 0;
    const PAVEMENT: u8 = 1;
    const YARD: u8 = 6;
    let (gw, tw, bw, eave) = (65i32, 128i32, 120i32, 260i32);
    let mut b: Vec<u8> = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 640, 10, gw, ox, oz, 5, tw, ox, oz, 1, 4, 0, 0] {
        b.extend(v.to_le_bytes());
    }
    for _ in 0..(gw * gw) {
        b.extend(140i16.to_le_bytes());
    }
    let (x0, z0) = (ox + 200, oz + 200);
    let (x1, z1) = (x0 + bw, z0 + 160);
    let (tx_lo, tx_hi) = ((x0 - ox) / 5, (x1 - ox) / 5);
    let (tz_lo, tz_hi) = ((z0 - oz) / 5, (z1 - oz) / 5);
    for j in 0..tw {
        for i in 0..tw {
            let top = if (tx_lo..tx_hi).contains(&i) && (tz_lo..tz_hi).contains(&j) { eave as i16 } else { NONE };
            b.extend(top.to_le_bytes());
        }
    }
    for j in 0..tw {
        let cls = if j < 14 { ROAD } else if j < 44 { PAVEMENT } else { YARD };
        b.extend(std::iter::repeat_n(cls, tw as usize));
    }
    b.extend(std::iter::repeat_n(3u8, (tw * tw) as usize));
    let style = 32u32 | (36 << 8) | (1 << 16) | (6 << 24);
    for v in [0i32, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, style as i32, 140] {
        b.extend(v.to_le_bytes());
    }
    let front_flags = 3u32 | 128 | ((eave as u32 & 0xFFFF) << 8) | ((2u32 | 32u32) << 24);
    for v in [[x0, z0, front_flags as i32], [x1, z0, 1], [x1, z1, 1], [x0, z1, 1 | 4]] {
        for n in v {
            b.extend(n.to_le_bytes());
        }
    }
    b.extend(b"SFF1");
    b.extend(1u32.to_le_bytes());
    for w in [0i32, 42, 0, bw, -1, 140, 0, 0, 1895, 1, eave - 140, 1] {
        b.extend(w.to_le_bytes());
    }
    b
}

#[test]
fn fittings_drawn_suppresses_ironwork_in_edited_paged_sectors() {
    struct FittingsResetGuard;
    impl Drop for FittingsResetGuard {
        fn drop(&mut self) {
            crate::ffi::fittings_drawn(0);
            crate::fittings::clear();
        }
    }

    let _bay = crate::bodies::tests::streaming::BayClearGuard;
    let _fittings = FittingsResetGuard;
    crate::podium::set(false);
    crate::bay::clear();
    crate::fittings::clear();
    crate::ffi::fittings_drawn(0);
    crate::bay::begin();
    let bytes = make_ironwork_bay_pack(0, 0);
    let ptr = crate::bay::room(bytes.len());
    // SAFETY: `bytes.len()` bytes were just reserved in `bay::room` and `ptr` is valid for that length.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
    assert_eq!(crate::bay::load(), 1);
    let _ = crate::bay::came();

    pristine::open(16 << 20);
    let mut scratch = crate::Scratch::new();
    let mut packet = vec![];

    // 1. Default / solver core (`fittings_drawn(0)`): paged store sees fire-escape steel & cornice brackets.
    let solver_store = Store::new(8 << 20);
    let count_escape_steel = |store: &Store| -> usize {
        let mut n = 0;
        for y in 200..224 {
            for z in 188..200 {
                for x in 244..276 {
                    if crate::kinds::material(store.kind(x, y, z)) == crate::kinds::STEEL {
                        n += 1;
                    }
                }
            }
        }
        n
    };
    let count_brackets = |store: &Store| -> usize {
        (204..316).filter(|&x| store.kind(x, 258, 195) != 0).count()
    };
    let solver_steel = count_escape_steel(&solver_store);
    let solver_brackets = count_brackets(&solver_store);
    assert!(solver_steel > 0, "solver core must retain fire-escape steel cells");
    assert!(solver_brackets > 10, "solver core must retain cornice bracket cells");

    // Warm the pristine cache in the same sector before enabling `fittings_drawn(1)` so we also prove
    // `pack_gen` invalidates stale pristine sectors instead of respawning cached ironwork.
    let mut warm_store = Store::new(8 << 20);
    warm_store.mutate(1, 0, &mut scratch, &[0, 260, 210, 204, 6, 0], &mut packet).unwrap();

    // 2. Drawn paged core (`fittings_drawn(1)`): pristine reads and edited/rebuilt sectors must omit
    // suppressed fire-escape steel and cornice brackets while keeping wall & cornice masonry intact.
    crate::ffi::fittings_drawn(1);
    let mut drawn_store = Store::new(8 << 20);
    assert_eq!(count_escape_steel(&drawn_store), 0, "drawn paged store must omit fire-escape steel before edits");
    assert_eq!(count_brackets(&drawn_store), 0, "drawn paged store must omit cornice brackets before edits");

    // Blast into the masonry wall right behind the fire escape (sector x=4, y=3, z=3) and near the cornice.
    let blast_wall = [0, 258, 212, 202, 8, 0];
    drawn_store.mutate(1, 0, &mut scratch, &blast_wall, &mut packet).unwrap();
    let blast_cornice = [0, 260, 256, 202, 6, 0];
    drawn_store.mutate(2, 0, &mut scratch, &blast_cornice, &mut packet).unwrap();

    assert_eq!(
        count_escape_steel(&drawn_store),
        0,
        "editing a sector beside a fire escape must not respawn suppressed ironwork steel cells",
    );
    assert_eq!(
        count_brackets(&drawn_store),
        0,
        "editing a sector beside a cornice must not respawn suppressed bracket cells",
    );
    // Unblasted cornice crown & wall masonry outside the blast sphere remain intact.
    assert_ne!(drawn_store.kind(212, 260, 195), 0, "unblasted cornice crown masonry must remain");
    assert_ne!(drawn_store.kind(212, 212, 202), 0, "unblasted wall masonry must remain");

    // 3. Disabling `fittings_drawn(0)` restores solver cells cleanly.
    crate::ffi::fittings_drawn(0);
    let restored_store = Store::new(8 << 20);
    assert_eq!(count_escape_steel(&restored_store), solver_steel);
    assert_eq!(count_brackets(&restored_store), solver_brackets);
}

#[test]
fn tower_clear_replaces_a_solid_lod_even_where_the_rooms_are_already_empty() {
    let mut scratch = crate::Scratch::new();
    let mut packet = Vec::new();
    let fine = Key { x: -1, y: 128, z: 0, level: 0 };
    let parent = fine.parent();
    let wall = 0x0e09;
    let wave = [5, 1, -16, -8, 8192, 8200, 8, 16, 0];
    for warm in [true, false] {
        let mut store = Store::new(1 << 20);
        if warm {
            seed(&mut store, fine, 0);
        }
        seed(&mut store, parent, wall);
        store.mutate(1, 0, &mut scratch, &wave, &mut packet).unwrap();
        let check = |s: &Store| {
            for x in 56..60 {
                for y in 0..4 {
                    for z in 4..8 {
                        assert_eq!(get(s, parent, [x, y, z]), 0, "coarse wall left in a cleared room, warm={warm}");
                    }
                }
            }
            assert_eq!(get(s, parent, [55, 0, 4]), wall);
            assert_eq!(get(s, parent, [60, 3, 7]), wall);
        };
        check(&store);
        assert!(store.damage.iter().all(|&v| v == 0));
        store.remove(parent);
        store.remove(fine);
        seed(&mut store, parent, wall);
        check(&store);
        store.mutate(2, 0, &mut scratch, &wave, &mut packet).unwrap();
        assert_eq!(store.ack, 2);
        assert!(packet.is_empty(), "repeat clears must coalesce");
    }
}
