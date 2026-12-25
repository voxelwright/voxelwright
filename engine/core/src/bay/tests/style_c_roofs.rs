use super::*;

/// #1101: under Style C a grey roof takes one of the building's roof tones (several greys and several warm ones,
/// none pale); hues, own and dark greys are left; and with the style off every tint is drawn as it is.
#[test]
fn style_c_roofs_vary_by_building_and_style_off_is_unchanged() {
    style(false);
    for t in 0..=255u8 { assert_eq!(roof_tint(t, || panic!("style off asked for a key")), t, "style off changed roof tint {t}"); }
    style(true);
    let mut seen = std::collections::BTreeSet::new();
    for key in 0..2000u32 {
        let r = roof_tint(3, || key);
        assert_eq!(r, roof_tint(9, || key), "a building's roof takes one tone whatever grey was baked");
        seen.insert(r);
    }
    let greys = seen.iter().filter(|&&c| c < 16).count();
    let warm = seen.iter().filter(|&&c| c >= 16 && (c - 16) / 10 <= 3).count();
    assert!(greys >= 3 && warm >= 4 && greys + warm == seen.len(), "roof tones {seen:?}");
    for (deck, cap) in STYLE_C_ROOFS {
        assert!(deck >= grey(7) && (deck < 16 || !matches!((deck - 16) % 10, 0 | 1 | 2 | 7)), "roof deck {deck} is pale");
        assert!(cap >= grey(7) && (cap < 16 || !matches!((cap - 16) % 10, 0 | 1)), "roof lip {cap} is paper pale");
        assert_ne!(deck, cap, "the lip vanishes into the deck");
    }
    // The pale and dusty cyan and blue tints the aerial gave single columns (picked on the patched roof corners).
    for t in [143u8, 163, 183, 164, 174] { assert!(seen.contains(&roof_tint(t, || 1)), "cool roof tint {t} stayed"); }
    for t in (0..=0u8).chain(12..=15) { assert_eq!(roof_tint(t, || 1), t, "style on changed dark/own roof tint {t}"); }
    // #1159: pale/iridescent aerial tints on pier sheds (cyan, teal, lilac) also take the building's roof tone.
    for t in [colour(13, 8), colour(14, 1), colour(16, 0), colour(20, 0)] {
        assert_eq!(roof_tint(t, || 42), roof_tint(3, || 42), "aerial roof tint {t} did not unify to building roof tone");
    }
    style(false);
}

/// #1101: the outer 40 cm of a re-toned deck is the lip; inside it the deck, and style off or a dark tint has none.
#[test]
fn style_c_roof_lip_runs_round_the_deck() {
    let b = Building { first: 0, count: 0, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None, storey: 32, module: 30, home: false, special: 0, ground_floor: 0, seed: 7, base: 0, has_surveyed_bays: false, guessed_wall: false, eave_med: 100, low: [0, 0], high: [200, 200], traits: BuildingTraits::default() };
    style(false);
    assert_eq!(style_c_deck(183, &b, 0.5, 1), 183);
    style(true);
    let (deck, lip) = style_c_roof(style_c_key(&b));
    for size in [1, 2, 4] { assert_eq!(style_c_deck(183, &b, 0.5, size), lip); }
    assert_eq!(style_c_deck(183, &b, 20.0, 1), deck);
    assert_eq!(style_c_deck(183, &b, 0.5, 8), deck, "a coarse box has no lip");
    assert_eq!(style_c_deck(14, &b, 0.5, 1), 14, "a dark roof is left");
    style(false);
}

/// #1159: Style C foliage remaps pale mint (`t2`) and muddy dusty (`t8`/`t9`) aerial leaves into rich saturated greens
/// (`hue 6..=8`, `tone 5 | 6`) and lifts `GRASS` lawns off muted `OWN`; style off leaves every tint untouched.
#[test]
fn style_c_foliage_saturates_and_style_off_is_unchanged() {
    style(false);
    for t in 0..=255u8 {
        assert_eq!(foliage_tint(t, false), t, "style off changed upper foliage tint {t}");
        assert_eq!(foliage_tint(t, true), t, "style off changed lower foliage tint {t}");
        assert_eq!(grass_tint(t), t, "style off changed grass tint {t}");
    }
    style(true);
    assert_eq!(grass_tint(OWN), colour(6, 5));
    for &(raw, lower, want_hue, want_tone) in &[
        (colour(9, 2), false, 7, 5),  // pastel mint -> rich kelly leaf
        (colour(10, 8), false, 7, 5), // dusty teal -> rich kelly leaf
        (colour(10, 9), true, 7, 6),  // dusty dark lower crown -> deep forest
        (colour(4, 8), false, 6, 5),  // muddy olive -> warm leaf green
        (colour(7, 8), false, 7, 5),  // dusty kelly -> rich kelly
        (colour(7, 6), false, 7, 6),  // dark leaf stays deep
    ] {
        let got = foliage_tint(raw, lower);
        assert_eq!(got, colour(want_hue, want_tone), "foliage_tint({raw}, {lower})");
    }
    style(false);
}

/// #1101: only the top course of a paper-white roofline changes; coloured trim, the courses under it and the style
/// off are left.
#[test]
fn style_c_cap_takes_the_paper_white_top_course_only() {
    let b = Building { first: 0, count: 0, wall: kind(PLASTER, WHITE), trim: kind(PLASTER, WHITE), glass: None, storey: 32, module: 30, home: false, special: 0, ground_floor: 0, seed: 7, base: 0, has_surveyed_bays: false, guessed_wall: false, eave_med: 100, low: [0, 0], high: [200, 200], traits: BuildingTraits::default() };
    let white = kind(PLASTER, WHITE);
    style(false);
    assert_eq!(style_c_cap(white, &b, 0, 1), white);
    style(true);
    for dy in [0, 1] {
        let k = style_c_cap(white, &b, dy, 1);
        assert!(k != white && material(k) == PLASTER, "cap at dy={dy} stayed paper white");
    }
    assert_eq!(style_c_cap(white, &b, -1, 1), white, "the course under the cap is the wall's");
    assert_ne!(style_c_cap(white, &b, -1, 2), white, "a 20 cm cell at dy=-1 is the top course");
    let red = kind(PLASTER, colour(0, 4));
    assert_eq!(style_c_cap(red, &b, 0, 1), red, "coloured trim is left");
    style(false);
}

/// #1108: noisy flat roofs (both axis-aligned and 45°-rotated) snap to one single interior height
/// with a crisp 1-cell parapet ring on the outline and one uniform median aerial roof colour (with
/// Style C `roof_tint` still layering cleanly on top).
#[test]
fn fitted_flat_roof_snaps_to_single_height_with_crisp_parapet_and_uniform_tint() {
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 2, 8, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    let mut tint = vec![grey(5); (tw * tw) as usize];

    // Bldg 0: axis-aligned 12 m x 10 m flat roof at ~240 with drainage tilt, ±2 cell lidar noise,
    // scalloped perimeter parapet, and mottled aerial greys.
    for j in 6..26 {
        for i in 4..28 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            let noise = (((i * 7 + j * 13) % 5) - 2) as i16;
            let tilt = ((i - 16) / 6) as i16;
            let on_edge = i == 4 || i == 27 || j == 6 || j == 25;
            top[k] = if on_edge { 246 + (i % 3) as i16 - 1 } else { 240 + noise + tilt };
            tint[k] = grey((4 + ((i + j) % 5)) as u8);
        }
    }
    // Bldg 1: 45-degree rotated square centered at (230, 160), half-diagonal 50, flat at ~320 with ±2 noise.
    for j in 0..tw {
        for i in 0..tw {
            let cx = i * tstep + 2;
            let cz = j * tstep + 2;
            if (cx - 230).abs() + (cz - 160).abs() <= 50 {
                let k = (j * tw + i) as usize;
                cls[k] = BUILT | PAVEMENT;
                let noise = (((i * 11 + j * 3) % 5) - 2) as i16;
                top[k] = 320 + noise;
                tint[k] = grey((6 + ((i * 3 + j) % 4)) as u8);
            }
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(&tint);
    let bstyle = 32 | (30 << 8);
    for (first, base) in [(0i32, 100i32), (4, 100)] {
        for v in [first, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, WHITE) as i32, bstyle, base] {
            bytes.extend(v.to_le_bytes());
        }
    }
    for [x, z, l] in [
        // Bldg 0: x=20..140, z=30..130
        [20i32, 130, 3], [20, 30, 1], [140, 30, 1], [140, 130, 4 | 1],
        // Bldg 1: 45° diamond around (230, 160)
        [230, 110, 3], [280, 160, 1], [230, 210, 1], [180, 160, 4 | 1],
    ] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }

    clear();
    roofs(true);
    style(false);
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
    assert_eq!(roof_kind(0, 0), 1, "bldg 0 must fit as Flat");
    assert_eq!(roof_kind(0, 1), 1, "rotated bldg 1 must fit as Flat");
    assert_eq!(roof_parapet(0, 0), footing(20, 80).0 - footing(21, 80).0, "reported rim matches the drawn one");
    assert_eq!(roof_parapet(0, 2), -1, "no such building");

    // 1. Interior flat facet of Bldg 0 is literally ONE height (zero terraced contours) and ONE tint.
    let mut deck_heights = std::collections::BTreeSet::new();
    let mut deck_kinds = std::collections::BTreeSet::new();
    for z in 32..128 {
        for x in 22..138 {
            let h = footing(x, z).0 - 1;
            deck_heights.insert(h);
            if x % 5 == 0 && z % 5 == 0 {
                deck_kinds.insert(kind_single(x, h, z));
            }
        }
    }
    assert_eq!(deck_heights.len(), 1, "flat deck must have 1 distinct height, got {deck_heights:?}");
    let deck_h = *deck_heights.iter().next().unwrap();
    assert!((deck_h - 240).abs() <= 1, "flat deck height {deck_h} strayed from 240");
    assert_eq!(deck_kinds.len(), 1, "flat roof must take one uniform median tint, got {deck_kinds:?}");
    assert_eq!(material(*deck_kinds.iter().next().unwrap()), ROOFING);

    // 2. Parapet ring sits strictly on the 1-cell outline (x=20, x=139, z=30, z=129) at one fixed height,
    //    and drops immediately back to `deck_h` at 2 cells inward (x=21, x=138, z=31, z=128).
    let parapet_h = footing(20, 80).0 - 1;
    assert!(parapet_h >= deck_h + 3 && parapet_h <= deck_h + 10, "parapet {parapet_h} vs deck {deck_h}");
    for z in 30..130 {
        assert_eq!(footing(20, z).0 - 1, parapet_h, "west parapet at z={z}");
        assert_eq!(footing(139, z).0 - 1, parapet_h, "east parapet at z={z}");
    }
    for x in 20..140 {
        assert_eq!(footing(x, 30).0 - 1, parapet_h, "north parapet at x={x}");
        assert_eq!(footing(x, 129).0 - 1, parapet_h, "south parapet at x={x}");
    }
    assert_eq!(footing(21, 80).0 - 1, deck_h, "parapet must not stray 2 cells inward");

    // 3. 45-degree rotated Bldg 1 also has a single flat interior height + crisp diagonal parapet.
    let mut rot_deck = std::collections::BTreeSet::new();
    for z in 125i32..195 {
        for x in 195i32..265 {
            if (x - 230).abs() + (z - 160).abs() <= 44 {
                rot_deck.insert(footing(x, z).0 - 1);
            }
        }
    }
    assert_eq!(rot_deck.len(), 1, "rotated flat roof must have 1 interior height, got {rot_deck:?}");
    let rot_h = *rot_deck.iter().next().unwrap();
    // Diagonal parapet along NE edge (x - 230) + (160 - z) = 49 (probe.far ~= 0.71 <= 1.0).
    let rot_rim = footing(255, 136).0 - 1;
    assert_eq!(rot_rim, rot_h + 4, "45-degree parapet must follow diagonal outline cleanly");

    // 4. Style C `roof_tint` still applies on top of fitted roofs.
    let off_kind = kind_single(80, deck_h, 80);
    style(true);
    let on_kind = kind_single(80, deck_h, 80);
    assert_eq!(material(on_kind), ROOFING);
    assert_eq!(on_kind, kind(ROOFING, roof_tint((off_kind >> 8) as u8, || STATE.with(|st| state_with_ref(&st.packs, |p| style_c_key(&p[0].buildings[0]))))));
    style(false);
    clear();
}

/// #1108: noisy Gable, Hip, and Shed roofs fit clean analytical planes without 0.5 m stair-stepping
/// or lidar spikes, with gable/hip ridges snapped to the outline's long axis.
#[test]
fn fitted_pitched_gable_hip_and_shed_roofs_produce_clean_planes_without_jagged_noise() {
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 3, 12, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];

    // Bldg 0 (Gable, long axis along z=20..140, short axis x=20..100, ridge at x=60, eave 180 -> ridge 204):
    for j in 4..28 {
        for i in 4..20 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            let wx = (i * tstep + 2) as f32 + 0.5;
            let ideal = 204.0 - 0.6 * (wx - 60.0).abs();
            let noise = (((i * 5 + j * 9) % 5) - 2) as f32;
            top[k] = (ideal + noise).round() as i16;
        }
    }
    // Bldg 1 (Hip, long axis x=140..280 (hu=70), short axis z=20..100 (hv=40), eave 190 -> ridge 218):
    for j in 4..20 {
        for i in 28..56 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            let wx = (i * tstep + 2) as f32 + 0.5;
            let wz = (j * tstep + 2) as f32 + 0.5;
            let tv = (wz - 60.0).abs() / 40.0;
            let tu = ((wx - 210.0).abs() - 30.0).max(0.0) / 40.0;
            let ideal = 218.0 - 28.0 * tv.max(tu);
            let noise = (((i * 3 + j * 11) % 3) - 1) as f32;
            top[k] = (ideal + noise).round() as i16;
        }
    }
    // Bldg 2 (Shed, x=140..260, z=160..240, pure slope along x rising from 200 to 236):
    for j in 32..48 {
        for i in 28..52 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            let wx = (i * tstep + 2) as f32 + 0.5;
            let ideal = 200.0 + 0.3 * (wx - 140.0);
            let noise = (((i * 7 + j * 5) % 3) - 1) as f32;
            top[k] = (ideal + noise).round() as i16;
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![colour(2, 6); (tw * tw) as usize]);
    let bstyle = 32 | (30 << 8) | (1 << 16);
    for (first, base) in [(0i32, 100i32), (4, 100), (8, 100)] {
        for v in [first, 4, kind(PLASTER, colour(3, 1)) as i32, kind(PLASTER, WHITE) as i32, bstyle, base] {
            bytes.extend(v.to_le_bytes());
        }
    }
    for [x, z, l] in [
        [20i32, 140, 3], [20, 20, 1], [100, 20, 1], [100, 140, 4 | 1],
        [140, 100, 3], [140, 20, 1], [280, 20, 1], [280, 100, 4 | 1],
        [140, 240, 3], [140, 160, 1], [260, 160, 1], [260, 240, 4 | 1],
    ] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }

    clear();
    roofs(true);
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    assert_eq!(roof_kind(0, 0), 3, "bldg 0 must fit as Gable");
    assert_eq!(roof_kind(0, 1), 4, "bldg 1 must fit as Hip");
    assert_eq!(roof_kind(0, 2), 2, "bldg 2 must fit as Shed");

    // Gable cross-section at z=80 rises monotonically to ridge x=60 and descends smoothly with step <= 1 cell!
    let mut prev = footing(22, 80).0 - 1;
    for x in 23..=59 {
        let cur = footing(x, 80).0 - 1;
        assert!(cur >= prev && cur - prev <= 1, "gable noise/step at x={x}: {prev} -> {cur}");
        prev = cur;
    }
    assert!(prev >= 200, "gable ridge height {prev} too low");
    // Ridge along z (long axis) stays perfectly level!
    let ridge_h = footing(60, 40).0 - 1;
    for z in 40..120 {
        assert_eq!(footing(60, z).0 - 1, ridge_h, "gable ridge wavered along long axis at z={z}");
    }

    // Hip slopes smoothly along both u (ends) and v (sides) with zero jitter.
    let mut prev_h = footing(142, 60).0 - 1;
    for x in 143..=180 {
        let cur = footing(x, 60).0 - 1;
        assert!(cur >= prev_h && cur - prev_h <= 1, "hip end slope jitter at x={x}: {prev_h} -> {cur}");
        prev_h = cur;
    }
    assert!(prev_h >= 214, "hip ridge height {prev_h} too low");

    // Shed slopes monotonically along x and stays perfectly flat along z (snapped to principal axis).
    let mut prev_s = footing(142, 200).0 - 1;
    for x in 143..=258 {
        let cur = footing(x, 200).0 - 1;
        assert!(cur >= prev_s && cur - prev_s <= 1, "shed slope jitter at x={x}: {prev_s} -> {cur}");
        prev_s = cur;
    }
    let s_mid = footing(200, 170).0 - 1;
    for z in 170..230 {
        assert_eq!(footing(200, z).0 - 1, s_mid, "shed cross-axis wavered at z={z}");
    }
    clear();
}

/// A one-roof `BAY1` pack for the fitter: a 16 m square building (x, z = 20..180, base 100) on a lot at
/// `ground` cells, its roof samples `tstep` apart and `roof(i, j)` high.
fn one_roof_pack(ground: i16, tstep: i32, roof: impl Fn(i32, i32) -> i16) -> Vec<u8> {
    let (gw, gstep, tw) = (33i32, 10i32, 320 / tstep);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(ground.to_le_bytes()); }
    let built = |i: i32, j: i32| [i, j].iter().all(|&n| (20..180).contains(&(n * tstep + tstep / 2)));
    for j in 0..tw {
        for i in 0..tw {
            bytes.extend(if built(i, j) { roof(i, j) } else { NONE }.to_le_bytes());
        }
    }
    for j in 0..tw {
        for i in 0..tw {
            bytes.push(if built(i, j) { BUILT | PAVEMENT } else { PAVEMENT });
        }
    }
    bytes.extend(vec![grey(8); (tw * tw) as usize]);
    for v in [0, 4, kind(CONCRETE, grey(5)) as i32, kind(PLASTER, WHITE) as i32, 35 | (32 << 8), 100] {
        bytes.extend(v.to_le_bytes());
    }
    for [x, z, l] in [[20i32, 180, 3], [20, 20, 1], [180, 20, 1], [180, 180, 4 | 1]] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }
    bytes
}

fn load_pack(bytes: &[u8]) {
    clear();
    roofs(true);
    style(false);
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);
}

/// #1108: rendering lifts every roof to `ground + 22`, so a flat deck under that on a lot up to 0.6 m over
/// the building's base must not be fitted.
#[test]
fn fitted_flat_roof_never_needs_the_ground_clearance_lift() {
    load_pack(&one_roof_pack(106, 5, |_, _| 122));
    assert_eq!(roof_kind(0, 0), 0, "a deck at 122 over ground at 106 would be drawn at 128");
    load_pack(&one_roof_pack(106, 5, |_, _| 128));
    assert_eq!(roof_kind(0, 0), 1, "a deck at 128 clears the same lot");
    assert_eq!(footing(100, 100).0 - 1, 128);
    load_pack(&one_roof_pack(100, 5, |_, _| 122));
    assert_eq!(roof_kind(0, 0), 1, "a deck at 122 clears a lot at the base");
    assert_eq!(footing(100, 100).0 - 1, 122);
    clear();
}

/// #1108: a rooftop box qualifies by its size in metres, so at 1 m sample spacing four samples are enough.
#[test]
fn fitted_rooftop_box_qualifies_by_size_at_one_metre_spacing() {
    load_pack(&one_roof_pack(100, 10, |i, j| if (6..8).contains(&i) && (6..8).contains(&j) { 316 } else { 300 }));
    assert_eq!(roof_kind(0, 0), 1, "the roof must fit as Flat");
    assert_eq!(roof_boxes_count(0), 1, "a 2 m square, 1.6 m tall box must be kept");
    assert_eq!(footing(70, 70).0 - 1, 316);
    clear();
}

/// #1108: clean rooftop boxes (>= 1.0 m tall and >= 1.5 x 1.5 m) stay well-formed while smaller
/// clutter (< 1.5 x 1.5 m or < 1.0 m) is dropped; high-residual roofs fall back cleanly; and
/// `BAYC` pre-cooking preserves fitted roofs and boxes bit-for-bit.
#[test]
fn fitted_rooftop_boxes_fallback_and_bayc_roundtrip() {
    let (gw, tw, gstep, tstep) = (33i32, 64i32, 10i32, 5i32);
    let mut bytes = Vec::new();
    for v in [0x3159_4142i32, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 2, 8, 0, 0] {
        bytes.extend(v.to_le_bytes());
    }
    for _ in 0..(gw * gw) { bytes.extend(100i16.to_le_bytes()); }
    let mut top = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];

    // Bldg 0: 16 m x 16 m flat commercial roof at 300 (x=20..180, z=20..180, i=4..36, j=4..36):
    // - Kept penthouse box: 2.5 m x 2.5 m (i=10..15, j=10..15) at 322 (+2.2 m) with ±1 noise.
    // - Dropped small vent: 1.0 m x 1.0 m (i=24..26, j=10..12) at 315 (+1.5 m, too narrow).
    // - Dropped low skylight: 2.0 m x 2.0 m (i=24..28, j=22..26) at 306 (+0.6 m, too short).
    for j in 4..36 {
        for i in 4..36 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            top[k] = if (10..15).contains(&i) && (10..15).contains(&j) {
                322 + ((i + j) % 3 - 1) as i16
            } else if (24..26).contains(&i) && (10..12).contains(&j) {
                315
            } else if (24..28).contains(&i) && (22..26).contains(&j) {
                306
            } else {
                300 + ((i * 3 + j) % 3 - 1) as i16
            };
        }
    }
    // Bldg 1: irregular multi-level turret/mansard complex (x=200..300, z=20..120, i=40..60, j=4..24)
    // with three distinct terraces (240 / 310 / 390) -> must fall back to `Scan`!
    for j in 4..24 {
        for i in 40..60 {
            let k = (j * tw + i) as usize;
            cls[k] = BUILT | PAVEMENT;
            top[k] = if i < 47 { 240 } else if i < 54 { 310 } else { 390 };
        }
    }
    for t in top { bytes.extend(t.to_le_bytes()); }
    bytes.extend(&cls);
    bytes.extend(vec![grey(8); (tw * tw) as usize]);
    let bstyle = 35 | (32 << 8);
    for (first, base) in [(0i32, 100i32), (4, 100)] {
        for v in [first, 4, kind(CONCRETE, grey(5)) as i32, kind(PLASTER, WHITE) as i32, bstyle, base] {
            bytes.extend(v.to_le_bytes());
        }
    }
    for [x, z, l] in [
        [20i32, 180, 3], [20, 20, 1], [180, 20, 1], [180, 180, 4 | 1],
        [200, 120, 3], [200, 20, 1], [300, 20, 1], [300, 120, 4 | 1],
    ] {
        for v in [x, z, l] { bytes.extend(v.to_le_bytes()); }
    }

    clear();
    roofs(true);
    let at = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len()) };
    assert_eq!(load(), 1);

    assert_eq!(roof_kind(0, 0), 1, "bldg 0 must fit as Flat");
    assert_eq!(roof_boxes_count(0), 1, "exactly 1 large penthouse box must be kept");
    assert_eq!(roof_kind(0, 1), 0, "multi-tier irregular bldg 1 must fall back to Scan");

    // Kept penthouse box is uniformly flat at ~322 with crisp wall sides (CONCRETE), not shingles!
    let mut box_heights = std::collections::BTreeSet::new();
    for z in 52..73 {
        for x in 52..73 {
            box_heights.insert(footing(x, z).0 - 1);
        }
    }
    assert_eq!(box_heights.len(), 1, "rooftop penthouse box top must be 1 clean height, got {box_heights:?}");
    let bh = *box_heights.iter().next().unwrap();
    assert!((bh - 322).abs() <= 1, "penthouse box height {bh} expected ~322");
    assert_eq!(material(kind_single(55, 310, 55)), CONCRETE, "penthouse vertical side wall must stay building wall material");

    // Small vent (1.0 x 1.0 m at x=125, z=55) and low skylight (+0.6 m at x=130, z=120) are dropped to flat deck (300).
    let deck_h = footing(100, 100).0 - 1;
    assert_eq!(footing(125, 55).0 - 1, deck_h, "small < 1.5 m vent must be dropped");
    assert_eq!(footing(130, 120).0 - 1, deck_h, "low < 1.0 m skylight must be dropped");

    // Fallback Bldg 1 preserves all three terrace levels untouched.
    assert_eq!(footing(215, 70).0 - 1, 240);
    assert_eq!(footing(252, 70).0 - 1, 310);
    assert_eq!(footing(285, 70).0 - 1, 390);

    // BAYC pre-cook round-trip preserves FittedRoof + RoofBox identically!
    let at_c = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at_c, bytes.len()) };
    let clen = cook(false);
    assert!(clen > 128, "cook must succeed");
    let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), clen as usize) }.to_vec();
    clear();
    let at2 = room(cooked.len());
    unsafe { std::ptr::copy_nonoverlapping(cooked.as_ptr(), at2, cooked.len()) };
    assert_eq!(load(), 1);
    assert_eq!(roof_kind(0, 0), 1);
    assert_eq!(roof_boxes_count(0), 1);
    assert_eq!(roof_kind(0, 1), 0);
    assert_eq!(footing(60, 60).0 - 1, bh);
    assert_eq!(footing(20, 100).0 - 1, deck_h + 4);
    assert_eq!(footing(125, 55).0 - 1, deck_h);

    // `bay_roofs(0)` disables fitting cleanly.
    clear();
    roofs(false);
    let at3 = room(bytes.len());
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), at3, bytes.len()) };
    assert_eq!(load(), 1);
    assert_eq!(roof_kind(0, 0), 0, "roofs(false) must leave all buildings in Scan mode");
    assert_eq!(roof_boxes_count(0), 0);
    roofs(true);
    clear();
}