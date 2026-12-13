use super::*;

/// A building as a raw pack row has it: its box in cells, its wall and trim kinds (trim's top bits are evidence),
/// whether it is a home, and its city number's byte.
#[derive(Clone, Copy)]
struct Row {
    lo: [i32; 2],
    hi: [i32; 2],
    wall: i32,
    trim: i32,
    home: bool,
    seed: u32,
}

/// A raw BAY1 pack, 40 m a side, holding `rows` (each a box outline) over flat ground.
fn pack(rows: &[Row]) -> Vec<u8> {
    let (gstep, gw, tstep, tw) = (40i32, 11i32, 20i32, 21i32);
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, rows.len() as i32, 4 * rows.len() as i32, 0, 0] {
        b.extend(w.to_le_bytes());
    }
    for _ in 0..gw * gw { b.extend(20i16.to_le_bytes()); }
    for _ in 0..tw * tw { b.extend(120i16.to_le_bytes()); }
    b.extend(std::iter::repeat_n(PAVEMENT, (tw * tw) as usize));
    b.extend(std::iter::repeat_n(0u8, (tw * tw) as usize));
    for (i, r) in rows.iter().enumerate() {
        let style = 30u32 | 26 << 8 | u32::from(r.home) << 16 | (r.seed & 255) << 24;
        for w in [4 * i as i32, 4, r.wall, r.trim, style as i32, 200] { b.extend(w.to_le_bytes()); }
    }
    for r in rows {
        for v in [[r.lo[0], r.lo[1], 3], [r.hi[0], r.lo[1], 3], [r.hi[0], r.hi[1], 3], [r.lo[0], r.hi[1], 3 | 4]] {
            for w in v { b.extend(w.to_le_bytes()); }
        }
    }
    b
}

/// A street of `n` lots 7.6 m wide, party wall to party wall, as the bake would colour them (pale plaster).
fn street(n: usize, at: i32, salt: u32) -> Vec<Row> {
    (0..n)
        .map(|i| {
            let x = at + i as i32 * 76;
            let seed = hash(x, 7, salt) & 255;
            Row { lo: [x, 100], hi: [x + 76, 300], wall: kind(PLASTER, colour(3, 0)) as i32, trim: kind(PLASTER, WHITE) as i32, home: i % 3 != 0, seed }
        })
        .collect()
}

fn walls(bytes: &[u8], on: bool) -> Vec<(Kind, Kind)> {
    style(on);
    let p = read_bay1(bytes, false).expect("pack reads");
    style(false);
    p.buildings.iter().map(|b| (b.wall, b.trim)).collect()
}

fn tone_of(k: Kind) -> (u8, u8) {
    let c = (k >> 8) as u8;
    assert!(c >= 16, "a hue, not a grey: {c}");
    ((c - 16) / 10, (c - 16) % 10)
}

/// The saturation the palette draws a colour byte at (engine/page/palette.ts: a pale tone's saturation is
/// scaled by what paint holds in that hue). Greys, white and a material's own colour have none to speak of.
fn saturation(c: u8) -> f32 {
    if c < 16 { return 0.0; }
    let (hue, tone) = ((c - 16) / 10, (c - 16) % 10);
    let holds = [0.95f32, 0.95, 0.55, 0.55, 0.7, 0.5];
    let h = hue as f32 / 4.0;
    let at = h.floor() as usize;
    let hold = holds[at % 6] + (holds[(at + 1) % 6] - holds[at % 6]) * (h - at as f32);
    match tone {
        0 => 0.14 * hold,
        1 => 0.26 * hold,
        2 => 0.40 * hold,
        7 => 0.16 * hold,
        3 => 0.55,
        4 => 0.78,
        5 => 0.70,
        6 => 0.60,
        8 => 0.26,
        _ => 0.30,
    }
}

/// A street of `n` lots whose walls take every hue and tone the bake can give a plaster wall, a grey and the
/// material's own colour, homes and low buildings alike.
fn varied(n: usize, salt: u32) -> Vec<Row> {
    street(n, 0, salt)
        .into_iter()
        .enumerate()
        .map(|(i, mut r)| {
            let c = match i % 13 {
                0 => grey(3),
                1 => OWN,
                _ => colour((i * 7 % 24) as u8, [0, 1, 2, 7, 3, 4, 5, 8, 9][i % 9]),
            };
            r.wall = kind(PLASTER, c) as i32;
            r.home = i % 4 != 0;
            r
        })
        .collect()
}

#[test]
fn style_off_keeps_every_wall_as_the_pack_has_it() {
    let mut rows = street(12, 0, 1);
    rows[4].wall = kind(BRICK, OWN) as i32;
    rows[7].trim |= 1 << 16; // measured by photographs
    let bytes = pack(&rows);
    for (r, (wall, trim)) in rows.iter().zip(walls(&bytes, false)) {
        assert_eq!(wall, r.wall as Kind);
        assert_eq!(trim, (r.trim & 0xffff) as Kind);
    }
}

#[test]
fn only_guessed_plaster_can_change_between_adjacent_rows_of_bays() {
    let mut rows = street(2, 0, 2);
    rows[1].trim |= 1 << 16; // measured paint even though no glass share was recorded
    style(true);
    let raw = read_bay1(&pack(&rows), false).unwrap();
    let mut cooked = Vec::new();
    write_bayc(&raw, &mut cooked);
    let p = read(&cooked).expect("cooked pair of guessed and measured walls");
    style(false);
    for (original, decoded) in raw.buildings.iter().zip(&p.buildings) {
        assert_eq!(decoded.wall, original.wall);
        assert_eq!(decoded.guessed_wall, original.guessed_wall);
    }
    assert!(p.buildings[0].guessed_wall);
    assert!(!p.buildings[1].guessed_wall);
    let probe = Probe {
        inside: true, far: 1.0, along: 180.0, round: 180.0, long: 360.0, looks: 3,
        side: 0, on: [180.0, 0.0], shop: None, escape_min: 0, house: Default::default(),
    };
    for mut b in p.buildings {
        b.ground_floor = 1;
        b.home = true;
        b.module = 36;
        b.seed = 59;
        let paint = frontage::paint(&b, &probe);
        assert_eq!(paint != b.wall, b.guessed_wall);
        assert_eq!(frontage::paint(&b, &Probe { along: 18.0, ..probe }), b.wall);
    }
}

#[test]
fn style_on_boosts_measured_walls_too_and_leaves_masonry() {
    let mut rows = street(12, 0, 2);
    rows[4].wall = kind(BRICK, colour(2, 1)) as i32;
    rows[7].wall = kind(PLASTER, colour(18, 0)) as i32;
    rows[7].trim |= 1 << 16; // measured by photographs
    let bytes = pack(&rows);
    let (off, on) = (walls(&bytes, false), walls(&bytes, true));
    assert_eq!(on[4], off[4], "a brick wall keeps its kind");
    assert_eq!(on[7].0, kind(PLASTER, colour(18, 2)), "a measured wall keeps its hue and is made more vivid (soft, in a loud hue)");
}

/// Round the 24-hue wheel, how many steps apart two hues are.
fn hue_gap(a: u8, b: u8) -> u8 {
    let d = a.abs_diff(b);
    d.min(24 - d)
}

/// The detector (#1057, #1103): Style C makes the city's own colours more vivid and never repaints them. A wall the
/// bake guessed moves onto the plates' spread of hues (`style_c_in_family`), then at most two steps round
/// the wheel to keep a neighbour's colour apart, and never into an off-plate hue; any other wall keeps its hue
/// exactly. None loses saturation (but in a loud hue, which is drawn soft, tone 2); a grey, white or the material's
/// own colour is not changed; and none is darkened (a deep, dark or dusty dark tone is never chosen, nor taken from
/// a wall that was not one).
#[test]
fn style_on_keeps_each_walls_colour_family_and_never_loses_saturation() {
    let (mut changed, mut moved) = (0, 0);
    for salt in 0..8 {
        let rows = varied(78, salt);
        let bytes = pack(&rows);
        let (off, on) = (walls(&bytes, false), walls(&bytes, true));
        for (i, (a, b)) in off.iter().zip(&on).enumerate() {
            let (was, now) = ((a.0 >> 8) as u8, (b.0 >> 8) as u8);
            assert_eq!(material(a.0), material(b.0), "building {i}: keeps its material");
            if was < 16 {
                assert_eq!(now, was, "building {i}: a grey or own colour ({was}) is not changed, got {now}");
                continue;
            }
            changed += usize::from(was != now);
            let ((h0, t0), (h1, t1)) = (tone_of(a.0), tone_of(b.0));
            moved += usize::from(h0 != h1);
            if style_c_guessed(a.0) {
                assert!(hue_gap(style_c_in_family(h0, t0), h1) <= 2, "building {i}: guessed hue {h0} became {h1}");
                assert!(!style_c_off_plate(h1), "building {i}: guessed hue {h0} became the off-plate {h1}");
            } else {
                assert_eq!(h1, h0, "building {i}: a wall the bake did not guess keeps its hue");
            }
            if matches!(t0, 0 | 1 | 2 | 7) {
                assert_eq!(t1, if style_c_loud(h1) { 2 } else { 3 }, "building {i}: pale hue {h0} tone {t0} became hue {h1} tone {t1}");
            } else {
                assert_eq!(t1, t0, "building {i}: tone {t0} became {t1}");
            }
            if !style_c_loud(h1) {
                assert!(saturation(now) >= saturation(was), "building {i}: colour {was} became {now}, less saturated");
            }
            assert!(t1 == t0 || !matches!(t1, 5 | 6 | 9), "building {i}: tone {t0} became the dark tone {t1}");
        }
    }
    assert!(changed > 100, "only {changed} walls changed");
    println!("changed {changed}, hue moved {moved}");
}

#[test]
fn style_on_pale_walls_take_mid_and_other_tones_are_left() {
    for hue in [0u8, 2, 13, 22] {
        for tone in [0u8, 1, 2, 7] {
            let mut rows = street(2, 0, 4);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            rows[1].home = false;
            rows[1].wall = rows[0].wall;
            let got = walls(&pack(&rows), true);
            let guessed = style_c_guessed(rows[0].wall as Kind);
            let to = if guessed { style_c_in_family(hue, tone) } else { hue };
            // The two lots share a hue and touch: a guessed pair, the one that outranks keeps it and the other is
            // nudged; a pair the bake did not guess both keep theirs (#1103).
            let kept = got.iter().filter(|w| tone_of(w.0) == (to, 3)).count();
            assert_eq!(kept, if guessed { 1 } else { 2 }, "hue {hue} pale tone {tone}: lots that keep their hue at mid");
            for w in &got {
                let (h, t) = tone_of(w.0);
                assert_eq!(t, if style_c_loud(h) { 2 } else { 3 }, "hue {hue} pale tone {tone}");
                assert!(hue_gap(h, to) <= 2);
            }
        }
        for tone in [3u8, 4, 5, 6, 8, 9] {
            let mut rows = street(1, 0, 40);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            assert_eq!(tone_of(walls(&pack(&rows), true)[0].0), (hue, tone), "hue {hue} tone {tone}");
        }
    }
}

/// Loud hues (yellow-green to mint, lavender) take the soft tone 2 where every other hue takes mid, and a wall
/// already at mid or stronger is left. (A lone building, so that no neighbour nudges it.)
#[test]
fn style_on_loud_hues_take_the_soft_tone() {
    for hue in 0..24u8 {
        for tone in [0u8, 1, 2, 7] {
            let mut rows = street(1, 0, 4);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            let to = if style_c_guessed(rows[0].wall as Kind) { style_c_in_family(hue, tone) } else { hue };
            let want = if style_c_loud(to) { 2 } else { 3 };
            assert_eq!(tone_of(walls(&pack(&rows), true)[0].0), (to, want), "hue {hue} tone {tone}");
        }
        let mut rows = street(1, 0, 4);
        rows[0].wall = kind(PLASTER, colour(hue, 4)) as i32;
        assert_eq!(tone_of(walls(&pack(&rows), true)[0].0), (hue, 4), "hue {hue} vivid is left");
    }
    let loud: Vec<u8> = (0..24).filter(|&h| style_c_loud(h)).collect();
    assert_eq!(loud, [4, 5, 6, 7, 8, 9, 10, 11, 17, 18, 19]);
}

/// Pairs of side-by-side buildings, plaster with a hue, that share one.
fn same_hue_pairs(w: &[(Kind, Kind)]) -> usize {
    let hue = |k: Kind| ((k >> 8) as u8 >= 16 && material(k) == PLASTER).then(|| tone_of(k).0);
    w.windows(2).filter(|p| hue(p[0].0).is_some() && hue(p[0].0) == hue(p[1].0)).count()
}

/// The nudge (owner, 2026-12-09): lots that touch and share a hue before the style (a hill street of beige and
/// gold) differ after it, each within two steps of its own hue.
#[test]
fn style_on_neighbours_that_shared_a_hue_now_differ() {
    let (mut before, mut after) = (0, 0);
    // The bake's guessed hues (the only walls the nudge moves, #1103).
    for (hue, salt) in [(3u8, 1u32), (4, 2), (14, 3), (22, 4), (9, 5), (2, 6), (16, 9), (1, 10)] {
        let mut rows = street(60, 0, salt);
        rows.iter_mut().for_each(|r| r.wall = kind(PLASTER, colour(hue, 0)) as i32);
        let bytes = pack(&rows);
        let (off, on) = (walls(&bytes, false), walls(&bytes, true));
        let (b, a) = (same_hue_pairs(&off), same_hue_pairs(&on));
        println!("hue {hue}: pairs sharing a hue {b} before, {a} after");
        assert_eq!(b, 59, "every neighbour pair shares hue {hue} to begin with");
        assert!(a * 10 <= b, "hue {hue}: {a} of {b} pairs still share a hue");
        before += b;
        after += a;
        for (x, y) in off.iter().zip(&on) {
            assert!(hue_gap(style_c_in_family(tone_of(x.0).0, tone_of(x.0).1), tone_of(y.0).0) <= 2);
            assert!(!style_c_off_plate(tone_of(y.0).0), "hue {hue} nudged off the plates");
        }
    }
    println!("pairs sharing a hue: {before} before, {after} after");
    assert!(after * 10 <= before);
}

/// A building's hue depends only on buildings a few away: where two packs of one street overlap, a lot well
/// inside both has the same colour in each, wherever either pack's edge falls.
#[test]
fn style_on_nudge_is_the_same_across_a_pack_seam() {
    let mut all = street(90, 0, 7);
    all.iter_mut().for_each(|r| r.wall = kind(PLASTER, colour(4, 1)) as i32);
    let (a, b) = (all[0..60].to_vec(), all[30..90].to_vec());
    let (wa, wb, whole) = (walls(&pack(&a), true), walls(&pack(&b), true), walls(&pack(&all), true));
    // Lots 30..60 are in both; each is compared with the whole street, from at least `STYLE_C_ROUNDS` in.
    for i in 30 + STYLE_C_ROUNDS..60 - STYLE_C_ROUNDS {
        assert_eq!(wa[i].0, whole[i].0, "lot {i} in the first pack");
        assert_eq!(wb[i - 30].0, whole[i].0, "lot {i} in the second pack");
    }
    assert!(whole.iter().any(|w| tone_of(w.0).0 != 13), "the street was nudged");
}

/// #1103: a wall its photographs measured keeps its hue exactly, even an off-plate one in a street that shares it;
/// the bake's guesses beside it move round it, and none lands in an off-plate hue.
#[test]
fn style_on_measured_walls_keep_their_hue_and_guesses_leave_the_off_plate_hues() {
    for hue in [16u8, 22, 4, 5, 3, 14] {
        let mut rows = street(24, 0, 11);
        for (i, r) in rows.iter_mut().enumerate() {
            r.wall = kind(PLASTER, colour(hue, [0, 1, 7][i % 3])) as i32;
            if i % 2 == 0 {
                r.trim |= 1 << 16; // measured by photographs
            }
        }
        let on = walls(&pack(&rows), true);
        for (i, (r, w)) in rows.iter().zip(&on).enumerate() {
            let h = tone_of(w.0).0;
            if i % 2 == 0 {
                assert_eq!(h, hue, "lot {i}: a measured wall keeps hue {hue}");
            } else {
                assert!(!style_c_off_plate(h), "lot {i}: guessed hue {hue} drawn in the off-plate {h}");
                assert!(hue_gap(h, style_c_in_family(hue, [0, 1, 7][i % 3])) <= 2, "lot {i}: guessed hue {hue} became {h}");
            }
            assert_eq!(tone_of(w.0).1, if style_c_loud(h) { 2 } else { 3 }, "lot {i}: wall {}", r.wall);
        }
    }
}

/// #1103 (CodeRabbit on #1363): a guess that shares its hue with a measured neighbour moves off it whichever of the
/// two outranks, since the measured wall never moves.
#[test]
fn style_on_a_guess_moves_off_a_measured_neighbours_hue_whatever_the_rank() {
    for salt in 0..16u32 {
        for measured in 0..2 {
            let mut rows = street(2, 0, salt);
            rows.iter_mut().for_each(|r| r.wall = kind(PLASTER, colour(3, 0)) as i32);
            rows[measured].trim |= 1 << 16;
            let on = walls(&pack(&rows), true);
            assert_eq!(tone_of(on[measured].0).0, 3, "salt {salt}: the measured wall keeps gold");
            assert_ne!(tone_of(on[1 - measured].0).0, 3, "salt {salt}: the guess beside it moved off gold");
        }
    }
}

/// Every kind is its own fixed point under the coarse rule (a cooked pack read again changes nothing), and the rule
/// never draws a guess off the plates.
#[test]
fn style_c_boost_is_a_fixed_point_and_keeps_guesses_on_the_plates() {
    for m in [PLASTER, BRICK, CONCRETE] {
        for c in 0..=255u8 {
            let k = kind(m, c);
            let once = style_c_boost(k);
            assert_eq!(style_c_boost(once), once, "kind {k}");
            if style_c_guessed(k) {
                assert!(!style_c_off_plate(tone_of(once).0), "guess {c} drawn off the plates");
            }
        }
    }
}

/// Greys and a material's own colour do not move and do not count as neighbours that need a different hue.
#[test]
fn style_on_nudge_leaves_greys_and_masonry_where_they_are() {
    let mut rows = street(6, 0, 8);
    rows[1].wall = kind(PLASTER, grey(3)) as i32;
    rows[2].wall = kind(PLASTER, grey(3)) as i32;
    rows[3].wall = kind(BRICK, colour(4, 0)) as i32;
    rows[4].wall = kind(PLASTER, OWN) as i32;
    let bytes = pack(&rows);
    let (off, on) = (walls(&bytes, false), walls(&bytes, true));
    for i in 1..5 {
        assert_eq!(on[i], off[i], "lot {i}");
    }
}

#[test]
fn style_on_trim_stays_unless_it_would_match_the_wall() {
    let mut rows = street(3, 0, 6);
    rows[0].wall = kind(PLASTER, colour(2, 1)) as i32;
    rows[0].trim = kind(PLASTER, colour(2, 3)) as i32; // the colour the wall is about to take
    rows[1].wall = kind(PLASTER, colour(2, 1)) as i32;
    rows[1].trim = kind(PLASTER, colour(10, 2)) as i32;
    rows[2].wall = kind(PLASTER, grey(3)) as i32;
    rows[2].trim = kind(PLASTER, WHITE) as i32;
    let got = walls(&pack(&rows), true);
    assert_eq!((got[0].1 >> 8) as u8, WHITE, "trim that would match the wall is lightened");
    assert_eq!((got[1].1 >> 8) as u8, colour(10, 2), "any other trim is kept");
    assert_eq!((got[2].1 >> 8) as u8, WHITE, "a grey wall's trim is kept");
}

/// A coarse BAY1 pack (bay/tiles.py) with the wall kind of each sample, over the same flat ground as `pack`.
fn coarse(kinds: &[Kind]) -> Vec<u8> {
    let (gstep, gw, tstep, tw) = (40i32, 11i32, 20i32, 21i32);
    assert_eq!(kinds.len(), (tw * tw) as usize);
    let mut b = Vec::new();
    for w in [0x3159_4142i32, 0, 0, 400, gstep, gw, 0, 0, tstep, tw, 0, 0, 0, 0, 0, 1] {
        b.extend(w.to_le_bytes());
    }
    for _ in 0..gw * gw { b.extend(20i16.to_le_bytes()); }
    for _ in 0..tw * tw { b.extend(120i16.to_le_bytes()); }
    b.extend(std::iter::repeat_n(PAVEMENT, (tw * tw) as usize));
    b.extend(std::iter::repeat_n(0u8, (tw * tw) as usize));
    for k in kinds { b.extend(k.to_le_bytes()); }
    b
}

/// A building does not change colour as the eye comes near: the wall a fine pack gives it and the wall the coarse
/// pack (read from BAY1, and cooked to BAYC and read back) gives the same kind are one.
#[test]
fn style_on_a_wall_is_the_same_in_the_fine_and_the_coarse_pack() {
    let rows = varied(78, 5);
    let fine = walls(&pack(&rows), true);
    let kinds: Vec<Kind> = (0..21 * 21).map(|i| rows[i % rows.len()].wall as Kind).collect();
    let bytes = coarse(&kinds);
    style(true);
    let raw = read_bay1(&bytes, false).expect("coarse reads").walls;
    let ptr = room(bytes.len());
    // SAFETY: `room(bytes.len())` allocates a contiguous buffer of `bytes.len()` bytes.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()); }
    let n = cook(false);
    assert!(n > 0, "cooks");
    // SAFETY: `cooked_ptr()` points to `n` bytes produced by `cook`.
    let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), n as usize) }.to_vec();
    let back = read(&cooked).expect("BAYC read").walls;
    style(false);
    let off = read_bay1(&bytes, false).expect("coarse reads off").walls;
    assert_eq!(off, kinds, "style off leaves the coarse walls");
    assert_eq!(raw, back, "a cooked coarse pack agrees with the raw one");
    for (i, w) in raw.iter().enumerate() {
        assert_eq!(*w, fine[i % rows.len()].0, "sample {i}: coarse and fine walls differ");
    }
}

#[test]
fn style_on_cooked_pack_carries_the_same_walls() {
    let bytes = pack(&street(10, 0, 3));
    style(true);
    let raw = read_bay1(&bytes, false).expect("raw").buildings.iter().map(|b| (b.wall, b.trim)).collect::<Vec<_>>();
    let ptr = room(bytes.len());
    // SAFETY: `room(bytes.len())` allocates a contiguous buffer of `bytes.len()` bytes.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()); }
    let n = cook(false);
    assert!(n > 0, "cooks");
    // SAFETY: `cooked_ptr()` points to `n` bytes produced by `cook`.
    let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), n as usize) }.to_vec();
    style(false);
    let back = read(&cooked).expect("BAYC read").buildings.iter().map(|b| (b.wall, b.trim)).collect::<Vec<_>>();
    assert_eq!(raw, back);
    assert_ne!(raw, walls(&bytes, false), "style on changed the walls");
}