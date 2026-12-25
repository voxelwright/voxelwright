use super::*;

#[test]
fn marks_room_rejects_oversize_before_allocating_and_accepts_coverage_afterward() {
    let capacity = STATE.with(|st| state_with_ref(&st.room, |r| r.capacity()));
    for bytes in [0, 8, 15, MAX_MARK_BYTES + 4, usize::MAX] {
        assert!(marks_room(bytes).is_null());
    }
    assert_eq!(STATE.with(|st| state_with_ref(&st.room, |r| r.capacity())), capacity);
    let coverage = [0x4b52_414di32, 1, 0, 0, 0, 2500, 2500];
    let at = marks_room(coverage.len() * 4);
    assert!(!at.is_null());
    STATE.with(|st| state_with_mut(&st.room, |r| {
        for (word, value) in r.as_chunks_mut::<4>().0.iter_mut().zip(coverage) {
            word.copy_from_slice(&value.to_le_bytes());
        }
    }));
    assert_eq!(marks(), 0);
    assert!(marked_place(42, 42));
    STATE.with(|st| state_with_mut(&st.marks, |m| *m = Marks::default()));
}

#[test]
fn compact_finish_keeps_coverage_and_drops_stale_profiles_over_budget() {
    let install = |words: &[i32], surface_only| {
        STATE.with(|st| state_with_mut(&st.room, |r| *r = words.iter().copied().flat_map(i32::to_le_bytes).collect()));
        load_marks(surface_only)
    };
    assert_eq!(install(&[0x4b52_414d, 1, 0, 0, 0, 100, 100], false), 0);
    assert_eq!(install(&[0x4b52_414d, 0, 1, 20, 20, 40, 20, 13], true), 1);
    assert!(marked_place(42, 42));
    assert!(STATE.with(|st| state_with_ref(&st.marks, |m| m.lines.bytes() > 0)));
    assert_eq!(install(&[0x4b52_414d, 0, 1, 32, 32, 17000, 17000, 13], true), -3);
    assert!(marked_place(42, 42));
    assert_eq!(STATE.with(|st| state_with_ref(&st.marks, |m| m.lines.bytes())), 0);
    STATE.with(|st| state_with_mut(&st.marks, |m| *m = Marks::default()));
}

#[test]
fn road_finish_distinguishes_memory_pressure_from_bad_geometry() {
    let refusal = Vec::<u8>::new().try_reserve(usize::MAX).unwrap_err();
    assert_eq!(MarkError::from(refusal), MarkError::Memory);
    let bad = [0x4b52_414d, 0, 1, i32::MIN, 0, i32::MAX, 1, 13];
    STATE.with(|st| state_with_mut(&st.room, |r| *r = bad.into_iter().flat_map(i32::to_le_bytes).collect()));
    assert_eq!(load_marks(true), -1);
}

#[test]
fn marks_reject_impossible_counts() {
    for (covers, segments) in [(-1, 0), (0, -1), (i32::MAX, 0), (0, i32::MAX)] {
        STATE.with(|st| state_with_mut(&st.room, |r| *r = [0x4b52_414d, covers, segments].into_iter().flat_map(i32::to_le_bytes).collect()));
        assert_eq!(marks(), -1);
    }
}

#[test]
fn pack_rejects_oversize_grids_and_spans() {
    for (gw, step, tw) in [(i32::MAX, 1, 0), (2, 1, i32::MAX), (3, i32::MAX, 2)] {
        let words = [0x3159_4142, 0, 0, 0, step, gw, 0, 0, 1, tw, 0, 0, 0, 0, 0, 0];
        let bytes: Vec<_> = words.into_iter().flat_map(i32::to_le_bytes).collect();
        assert!(read(&bytes).is_none());
    }
}

#[test]
fn pack_rejects_a_fixture_count_past_its_rows() {
    // The smallest tile: a 2x2 ground, nothing on it, and a fixture block that says it holds four thousand million
    // rows and holds none. (137 GB of room on a 64-bit host; in Wasm 2^26 rows were already past what it can ask.)
    let head: [i32; 16] = [MAGIC_BAY1 as i32, 0, 0, 0, 10, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    let mut bytes: Vec<u8> = head.into_iter().flat_map(i32::to_le_bytes).collect();
    bytes.extend_from_slice(&[0; 8]);
    assert!(read_bay1(&bytes, false).is_some(), "the tile without the block reads");
    bytes.extend_from_slice(b"SFST");
    bytes.extend_from_slice(&u32::MAX.to_le_bytes());
    assert!(read_bay1(&bytes, false).is_none());
}

#[test]
fn patch_index_empty_is_zero_bytes_and_populated_matches() {
    let empty = PatchIndex::build(97_969, |_| {});
    assert!(empty.is_empty());
    assert_eq!(empty.heap_bytes(), 0);
    assert!(empty.get(0).is_empty());
    assert!(empty.get(97_968).is_empty());

    let populated = PatchIndex::build(16, |push| {
        push(2, 10);
        push(2, 20);
        push(7, 42);
        push(15, 99);
    });
    assert!(!populated.is_empty());
    assert_eq!(populated.get(0), &[]);
    assert_eq!(populated.get(2), &[10, 20]);
    assert_eq!(populated.get(7), &[42]);
    assert_eq!(populated.get(15), &[99]);
    assert_eq!(populated.get(16), &[]);
}

#[test]
fn median9_and_sort_small_match_stdlib() {
    // Exhaustive 0-1 principle proof: every 9-bit binary vector proves exact median for all totally ordered i16 inputs.
    for mask in 0u16..512 {
        let mut v = [0i16; 9];
        for (i, slot) in v.iter_mut().enumerate() {
            *slot = i16::from((mask >> i) & 1 != 0);
        }
        let expected = i16::from(mask.count_ones() >= 5);
        assert_eq!(median9(v), expected, "mask={mask:#011b}");
    }
    // Signed extremes + deterministic pseudo-random slices for both helpers.
    let mut s: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut next = || {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        s as i16
    };
    let extremes = [i16::MIN, i16::MAX, -1, 0, 1, i16::MIN + 1, i16::MAX - 1, -18, 18];
    let mut sorted = extremes;
    sorted.sort_unstable();
    assert_eq!(median9(extremes), sorted[4]);
    for _ in 0..256 {
        let mut v = [0i16; 9];
        for slot in &mut v { *slot = next(); }
        let mut ref_v = v;
        ref_v.sort_unstable();
        assert_eq!(median9(v), ref_v[4]);
        let mut small = v;
        sort_small_i16(&mut small);
        assert_eq!(small, ref_v);
    }
}

#[test]
fn bayc_roundtrip_matches_raw_pack_bit_for_bit() {
    let gstep = 10i32;
    let gw = 16i32;
    let gx0 = 500_000i32;
    let gz0 = 670_000i32;
    let tstep = 5i32;
    let tw = 32i32;
    let tx0 = gx0;
    let tz0 = gz0;
    let mut ground = vec![100i16; (gw * gw) as usize];
    // Add a 1-cell sinkhole and a 3x3 enclosed pit so clean_ground actively modifies terrain.
    ground[5 * gw as usize + 5] = 70;
    for dj in 9..=11 {
        for di in 9..=11 {
            ground[dj * gw as usize + di] = 75;
        }
    }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut class = vec![ROAD; (tw * tw) as usize];
    let mut tint = vec![8u8; (tw * tw) as usize];
    for j in 0..tw {
        for i in 0..tw {
            let k = (j * tw + i) as usize;
            class[k] = if i < 4 { PAVEMENT } else { ROAD | 128 };
            tint[k] = 7;
            if (6..=18).contains(&i) && (6..=18).contains(&j) {
                top[k] = 180;
                class[k] = PAVEMENT;
            }
        }
    }
    // Single-cell rooftop lidar spike and a small canopy crown.
    top[12 * tw as usize + 12] = 240;
    for j in 22..=26 {
        for i in 22..=26 {
            let k = (j * tw + i) as usize;
            class[k] = PAVEMENT | CANOPY;
            top[k] = 195;
        }
    }
    // One rectangular building footprint (with street-facing flag bit 2 + open air bit 1).
    let bx0 = tx0 + 6 * tstep;
    let bx1 = tx0 + 18 * tstep;
    let bz0 = tz0 + 6 * tstep;
    let bz1 = tz0 + 18 * tstep;
    let verts: [[i32; 3]; 4] = [
        [bx0, bz0, 3],
        [bx1, bz0, 3],
        [bx1, bz1, 1],
        [bx0, bz1, 1 | 4],
    ];
    let bldg_row: [i32; 6] = [0, 4, kind(BRICK, colour(2, 3)) as i32, (kind(CONCRETE, grey(3)) as i32) | (1 << 16) | (45 << 17) | (1 << 24), 32 | (24 << 8) | (1 << 16), 100];
    let trunks: [[i32; 4]; 1] = [[tx0 + 24 * tstep, tz0 + 24 * tstep, 195, 2 | (20 << 8)]];
    let fixtures: [[i32; 8]; 2] = [
        // Normal steel pole fixture
        [tx0 + 10, 100, tz0 + 10, tx0 + 10, 180, tz0 + 10, 12, kind(STEEL, grey(5)) as i32],
        // Dark overhead catenary wire fixture (stripped when strip_wires == true)
        [tx0 + 20, 160, tz0 + 20, tx0 + 80, 160, tz0 + 20, 2, WIRE_DARK_KIND],
    ];
    let mut raw = Vec::new();
    let head: [i32; 16] = [
        MAGIC_BAY1 as i32, 0, 0, 0,
        gstep, gw, gx0, gz0,
        tstep, tw, tx0, tz0,
        1, verts.len() as i32, trunks.len() as i32, 0,
    ];
    for w in head { raw.extend_from_slice(&w.to_le_bytes()); }
    for g in ground { raw.extend_from_slice(&g.to_le_bytes()); }
    for t in top { raw.extend_from_slice(&t.to_le_bytes()); }
    raw.extend_from_slice(&class);
    raw.extend_from_slice(&tint);
    for w in bldg_row { raw.extend_from_slice(&w.to_le_bytes()); }
    for v in verts { for w in v { raw.extend_from_slice(&w.to_le_bytes()); } }
    for t in trunks { for w in t { raw.extend_from_slice(&w.to_le_bytes()); } }
    raw.extend_from_slice(b"SFST");
    raw.extend_from_slice(&(fixtures.len() as u32).to_le_bytes());
    for f in fixtures { for w in f { raw.extend_from_slice(&w.to_le_bytes()); } }

    for strip_wires in [false, true] {
        let p_raw = read_bay1(&raw, strip_wires).expect("raw BAY1 parse");
        if strip_wires {
            assert_eq!(p_raw.fixtures.len(), 1, "wire fixture must be stripped when strip_wires=true");
        } else {
            assert_eq!(p_raw.fixtures.len(), 2, "wire fixture must stay when strip_wires=false");
        }
        let ptr = room(raw.len());
        // SAFETY: `room(raw.len())` allocates a contiguous buffer of `raw.len()` bytes.
        unsafe { std::ptr::copy_nonoverlapping(raw.as_ptr(), ptr, raw.len()); }
        let cooked_len = cook(strip_wires);
        assert!(cooked_len > 128, "cook must emit valid BAYC buffer");
        // SAFETY: `cooked_ptr()` points to `cooked_len` bytes produced by `cook`.
        let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), cooked_len as usize) }.to_vec();
        let p_cooked = read(&cooked).expect("BAYC read");

        assert_eq!(p_cooked.gstep, p_raw.gstep);
        assert_eq!(p_cooked.gw, p_raw.gw);
        assert_eq!(p_cooked.gx0, p_raw.gx0);
        assert_eq!(p_cooked.gz0, p_raw.gz0);
        assert_eq!(p_cooked.tstep, p_raw.tstep);
        assert_eq!(p_cooked.tw, p_raw.tw);
        assert_eq!(p_cooked.tx0, p_raw.tx0);
        assert_eq!(p_cooked.tz0, p_raw.tz0);
        assert_eq!(p_cooked.pw, p_raw.pw);
        assert_eq!(p_cooked.bw, p_raw.bw);
        assert_eq!(p_cooked.ground, p_raw.ground);
        assert_eq!(p_cooked.top, p_raw.top);
        assert_eq!(p_cooked.class, p_raw.class);
        assert_eq!(p_cooked.tint, p_raw.tint);
        assert_eq!(p_cooked.under_leaf_road, p_raw.under_leaf_road);
        assert_eq!(p_cooked.walls, p_raw.walls);
        assert_eq!(p_cooked.verts, p_raw.verts);
        assert_eq!(p_cooked.edge_len.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
                   p_raw.edge_len.iter().map(|v| v.to_bits()).collect::<Vec<_>>());
        assert_eq!(p_cooked.trunks, p_raw.trunks);
        assert_eq!(p_cooked.fixtures, p_raw.fixtures);
        assert_eq!(p_cooked.near.offsets, p_raw.near.offsets);
        assert_eq!(p_cooked.near.data, p_raw.near.data);
        assert_eq!(p_cooked.stems.offsets, p_raw.stems.offsets);
        assert_eq!(p_cooked.stems.data, p_raw.stems.data);
        assert_eq!(p_cooked.fixtures_near.offsets, p_raw.fixtures_near.offsets);
        assert_eq!(p_cooked.fixtures_near.data, p_raw.fixtures_near.data);
        assert_eq!(p_cooked.restored_sidewalk, p_raw.restored_sidewalk);
        assert_eq!(p_cooked.lows, p_raw.lows);
        assert_eq!(p_cooked.highs, p_raw.highs);
        assert_eq!(p_cooked.buildings.len(), p_raw.buildings.len());
        for (a, b) in p_cooked.buildings.iter().zip(p_raw.buildings.iter()) {
            assert_eq!((a.first, a.count, a.wall, a.trim, a.glass.map(f32::to_bits), a.storey, a.module, a.home),
                       (b.first, b.count, b.wall, b.trim, b.glass.map(f32::to_bits), b.storey, b.module, b.home));
            assert_eq!(a.guessed_wall, b.guessed_wall);
            assert_eq!(a.traits, b.traits);
            assert_eq!((a.special, a.ground_floor, a.seed, a.base, a.has_surveyed_bays, a.eave_med, a.low, a.high),
                       (b.special, b.ground_floor, b.seed, b.base, b.has_surveyed_bays, b.eave_med, b.low, b.high));
        }
    }
}

#[test]
fn bayc_rejects_malformed_and_truncated_buffers() {
    assert!(read(&[]).is_none());
    assert!(read(b"BAYC").is_none());
    let mut bad_ver = vec![0u8; 128];
    bad_ver[0..4].copy_from_slice(&MAGIC_BAYC.to_le_bytes());
    bad_ver[4..8].copy_from_slice(&99u32.to_le_bytes());
    assert!(read(&bad_ver).is_none());

    // Construct a valid cooked pack, then mutate it to verify bounds & validation checks never panic.
    let raw = {
        let mut r = Vec::new();
        let head: [i32; 16] = [MAGIC_BAY1 as i32, 0, 0, 0, 10, 6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        for w in head { r.extend_from_slice(&w.to_le_bytes()); }
        for _ in 0..36 { r.extend_from_slice(&50i16.to_le_bytes()); }
        r
    };
    let p = read(&raw).expect("valid minimal BAY1");
    let mut cooked = Vec::new();
    write_bayc(&p, &mut cooked);
    assert!(read(&cooked).is_some());
    // Truncated by 1 byte
    assert!(read(&cooked[..cooked.len() - 1]).is_none());
    // Trailing garbage byte
    let mut extra = cooked.clone();
    extra.push(0);
    assert!(read(&extra).is_none());
    // Bad pw/bw mismatch
    let mut bad_pw = cooked.clone();
    bad_pw[40..44].copy_from_slice(&99u32.to_le_bytes());
    assert!(read(&bad_pw).is_none());
    // Invalid CSR data index
    let mut bad_csr = cooked.clone();
    bad_csr[80..84].copy_from_slice(&2u32.to_le_bytes()); // near.offsets.len = 2
    bad_csr[84..88].copy_from_slice(&1u32.to_le_bytes()); // near.data.len = 1 (n_buildings = 0)
    assert!(read(&bad_csr).is_none());
}