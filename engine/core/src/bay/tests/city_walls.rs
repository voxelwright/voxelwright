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

fn walls(bytes: &[u8]) -> Vec<(Kind, Kind)> {
    let p = read_bay1(bytes, false).expect("pack reads");
    p.buildings.iter().map(|b| (b.wall, b.trim)).collect()
}

fn raw_walls(rows: &[Row]) -> Vec<(Kind, Kind)> {
    rows.iter().map(|r| (r.wall as Kind, (r.trim & 0xffff) as Kind)).collect()
}

fn tone_of(k: Kind) -> (u8, u8) {
    let c = (k >> 8) as u8;
    assert!(c >= 16, "a hue, not a grey: {c}");
    ((c - 16) / 10, (c - 16) % 10)
}

/// Exact linear sRGB palette mirror of `engine/page/palette.ts` for colour byte `c` (`1..=255`).
fn palette_linear_rgb(c: u8) -> [f32; 3] {
    if c == 0 {
        return [0.0, 0.0, 0.0];
    }
    if c < 16 {
        let v = 0.86 - ((c - 1) as f32 / 14.0) * 0.8;
        return [v.powf(2.2), v.powf(2.2), (v * 0.99).powf(2.2)];
    }
    let hue = ((c - 16) / 10) as f32;
    let tone = (c - 16) % 10;
    const TONES: [(f32, f32); 10] = [
        (0.14, 0.97), (0.26, 0.94), (0.40, 0.88), (0.55, 0.80), (0.78, 0.86),
        (0.70, 0.55), (0.60, 0.32), (0.16, 0.80), (0.26, 0.62), (0.30, 0.42),
    ];
    const HOLDS: [f32; 6] = [0.95, 0.95, 0.55, 0.55, 0.70, 0.50];
    let h = hue / 4.0;
    let at = h.floor() as usize;
    let holds = HOLDS[at % 6] + (HOLDS[(at + 1) % 6] - HOLDS[at % 6]) * (h - at as f32);
    let (s, bright) = match tone {
        0 => (0.14 * holds, 0.93),
        1 => (0.26 * holds, 0.88),
        2 => (0.40 * holds, 0.80),
        7 => (0.16 * holds, 0.76),
        _ => TONES[tone as usize],
    };
    let v = bright * 0.84;
    let chan = |n: f32| {
        let k = (n + h) % 6.0;
        (v - v * s * k.min(4.0 - k).clamp(0.0, 1.0)).powf(2.2)
    };
    [chan(5.0), chan(3.0), chan(1.0)]
}

/// OKLab `(L, C, hue_deg)` of palette colour byte `c` (Ottosson 2020 linear sRGB -> OKLab).
fn palette_oklab_lch(c: u8) -> (f32, f32, f32) {
    let [r, g, b] = palette_linear_rgb(c);
    let l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b).cbrt();
    let m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b).cbrt();
    let s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b).cbrt();
    let big_l = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
    let a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
    let b_ok = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
    let chroma = a.hypot(b_ok);
    let hue = b_ok.atan2(a).to_degrees().rem_euclid(360.0);
    (big_l, chroma, hue)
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
fn only_guessed_plaster_can_change_between_adjacent_rows_of_bays() {
    let mut rows = street(2, 0, 2);
    rows[1].trim |= 1 << 16; // measured paint even though no glass share was recorded
    let raw = read_bay1(&pack(&rows), false).unwrap();
    let mut cooked = Vec::new();
    write_bayc(&raw, &mut cooked);
    let p = read(&cooked).expect("cooked pair of guessed and measured walls");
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
fn style_on_keeps_measured_walls_truthful_and_leaves_masonry() {
    let mut rows = street(12, 0, 2);
    rows[4].wall = kind(BRICK, colour(2, 1)) as i32;
    rows[7].wall = kind(PLASTER, colour(18, 0)) as i32;
    rows[7].trim |= 1 << 16; // measured by photographs
    let bytes = pack(&rows);
    let (off, on) = (raw_walls(&rows), walls(&bytes));
    assert_eq!(on[4], off[4], "a brick wall keeps its kind");
    assert_eq!(on[7].0, kind(PLASTER, colour(18, 0)), "a measured pale wall keeps its exact hue and truthful tone 0");
}

/// Round the 24-hue wheel, how many steps apart two hues are.
fn hue_gap(a: u8, b: u8) -> u8 {
    let d = a.abs_diff(b);
    d.min(24 - d)
}

/// Plaster & Chrome (#2648): Style C keeps every wall at its truthful tone instead of lifting pale SF walls up to
/// tone 3. A wall the bake guessed moves onto the plates' spread of hues (`style_c_in_family`), then at most two steps
/// round the wheel to keep a neighbour's colour apart, and never into an off-plate hue, while preserving its tone; any
/// other wall keeps both its hue and tone exactly. Greys, white, and own colours never change, and no wall is darkened.
#[test]
fn style_on_keeps_each_walls_colour_family_and_truthful_tone() {
    let mut moved = 0;
    for salt in 0..8 {
        let rows = varied(78, salt);
        let bytes = pack(&rows);
        let (off, on) = (raw_walls(&rows), walls(&bytes));
        for (i, (a, b)) in off.iter().zip(&on).enumerate() {
            let (was, now) = ((a.0 >> 8) as u8, (b.0 >> 8) as u8);
            assert_eq!(material(a.0), material(b.0), "building {i}: keeps its material");
            if was < 16 {
                assert_eq!(now, was, "building {i}: a grey or own colour ({was}) is not changed, got {now}");
                continue;
            }
            let ((h0, t0), (h1, t1)) = (tone_of(a.0), tone_of(b.0));
            moved += usize::from(h0 != h1);
            if style_c_guessed(a.0) {
                assert!(hue_gap(style_c_in_family(h0, t0), h1) <= 2, "building {i}: guessed hue {h0} became {h1}");
                assert!(!style_c_off_plate(h1), "building {i}: guessed hue {h0} became the off-plate {h1}");
            } else {
                assert_eq!(h1, h0, "building {i}: a wall the bake did not guess keeps its hue");
            }
            assert_eq!(t1, t0, "building {i}: hue {h0} tone {t0} became hue {h1} tone {t1} (truthful tone must hold)");
        }
    }
    assert!(moved >= 32, "only {moved} guessed walls remapped/nudged");
    println!("hue moved {moved}");
}

#[test]
fn style_on_pale_walls_keep_truthful_tone_and_other_tones_are_left() {
    for hue in [0u8, 2, 13, 22] {
        for tone in [0u8, 1, 2, 7] {
            let mut rows = street(2, 0, 4);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            rows[1].home = false;
            rows[1].wall = rows[0].wall;
            let got = walls(&pack(&rows));
            let guessed = style_c_guessed(rows[0].wall as Kind);
            let to = if guessed { style_c_in_family(hue, tone) } else { hue };
            // The two lots share a hue and touch: a guessed pair, the one that outranks keeps it and the other is
            // nudged; a pair the bake did not guess both keep theirs (#1103). Both keep their truthful tone (#2648).
            let kept = got.iter().filter(|w| tone_of(w.0) == (to, tone)).count();
            assert_eq!(kept, if guessed { 1 } else { 2 }, "hue {hue} pale tone {tone}: lots keeping hue and tone");
            for w in &got {
                let (h, t) = tone_of(w.0);
                assert_eq!(t, tone, "hue {hue} pale tone {tone} must not be lifted to tone {t}");
                assert!(hue_gap(h, to) <= 2);
            }
        }
        for tone in [3u8, 4, 5, 6, 8, 9] {
            let mut rows = street(1, 0, 40);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            assert_eq!(tone_of(walls(&pack(&rows))[0].0), (hue, tone), "hue {hue} tone {tone}");
        }
    }
}

/// Plaster & Chrome (#2648): known/surveyed pale SF walls stay within real SF plaster chroma (`C <= 0.07`, typical
/// median `<= 0.035`), never artificially boosted to tone 3 (`C > 0.08`, median `> 0.12`).
#[test]
fn style_on_known_pale_walls_stay_in_real_sf_chroma_and_never_boost_to_tone_3() {
    // Prove the old tone-3 boost would fail this gate on every hue.
    let mut tone3_chromas: Vec<f32> = (0..24u8).map(|h| palette_oklab_lch(colour(h, 3)).1).collect();
    tone3_chromas.sort_by(f32::total_cmp);
    assert!(tone3_chromas[0] > 0.08, "tone 3 minimum chroma should exceed real pale plaster bound");
    assert!(tone3_chromas[tone3_chromas.len() / 2] > 0.12, "tone 3 median chroma should be inflated");

    // Known/photographed pale walls (tones 0, 1, 7) keep their truthful tone and stay within C <= 0.07.
    let mut known_chromas = Vec::new();
    for hue in 0..24u8 {
        for &tone in &[0u8, 1, 7] {
            let mut rows = street(1, 0, 4);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            rows[0].trim |= 1 << 16; // measured by photographs
            let out = walls(&pack(&rows))[0].0;
            assert_eq!(tone_of(out), (hue, tone), "measured hue {hue} tone {tone} must stay truthful");
            let (_, chroma, _) = palette_oklab_lch((out >> 8) as u8);
            assert!(chroma <= 0.07, "measured pale wall hue {hue} tone {tone} chroma {chroma:.4} > 0.07");
        }
        // Weight tones by SF's typical pale plaster distribution (mostly tone 0 / dusty pale 7, some pastel 1).
        for &tone in &GUESS_TONES {
            let mut rows = street(1, 0, 4);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            rows[0].trim |= 1 << 16;
            let out = walls(&pack(&rows))[0].0;
            known_chromas.push(palette_oklab_lch((out >> 8) as u8).1);
        }
    }
    known_chromas.sort_by(f32::total_cmp);
    let median = known_chromas[known_chromas.len() / 2];
    assert!(median <= 0.035, "typical known pale SF wall median chroma {median:.4} > 0.035");

    // Guessed pale walls also preserve tone (never bumped to tone 3) and stay within C <= 0.07.
    let mut guessed_chromas = Vec::new();
    for &hue in &GUESS_HUES {
        for &tone in &GUESS_TONES {
            let mut rows = street(1, 0, 4);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            let out = walls(&pack(&rows))[0].0;
            let (out_hue, out_tone) = tone_of(out);
            assert_eq!(out_tone, tone, "guessed hue {hue} tone {tone} must not boost to tone {out_tone}");
            assert_ne!(out_tone, 3, "guessed wall must never be lifted to tone 3");
            assert!(!style_c_off_plate(out_hue), "guessed wall must stay on balanced hues");
            let (_, chroma, _) = palette_oklab_lch((out >> 8) as u8);
            assert!(chroma <= 0.07, "guessed pale wall hue {hue} tone {tone} chroma {chroma:.4} > 0.07");
            guessed_chromas.push(chroma);
        }
    }
    guessed_chromas.sort_by(f32::total_cmp);
    let guessed_median = guessed_chromas[guessed_chromas.len() / 2];
    assert!(guessed_median <= 0.035, "guessed pale SF wall median chroma {guessed_median:.4} > 0.035");
}

/// Plaster & Chrome (#2648): photographed strong accents (e.g., teal Mission storefront, red trim/wall, terracotta,
/// cobalt) keep their exact hue and high chroma intact without collapsing to grey.
#[test]
fn style_on_vibrant_photographed_accents_preserve_hue_and_chroma() {
    let accents = [
        ("teal Mission storefront", colour(11, 4)),
        ("red storefront/trim", colour(0, 4)),
        ("terracotta mid", colour(1, 3)),
        ("cobalt storefront", colour(15, 4)),
        ("coral accent", colour(23, 3)),
        ("ochre accent", colour(3, 4)),
    ];
    for (label, c) in accents {
        let mut rows = street(1, 0, 4);
        rows[0].wall = kind(PLASTER, c) as i32;
        rows[0].trim = (kind(PLASTER, colour(0, 4)) as i32) | (1 << 16); // measured + red trim
        let (wall_out, trim_out) = walls(&pack(&rows))[0];
        assert_eq!(wall_out, kind(PLASTER, c), "{label}: photographed accent wall must stay exact");
        let (_, c_in, h_in) = palette_oklab_lch(c);
        let (_, c_out, h_out) = palette_oklab_lch((wall_out >> 8) as u8);
        assert!(c_out >= 0.08, "{label}: accent collapsed to grey (C={c_out:.4})");
        assert!((c_out - c_in).abs() < 1e-6 && (h_out - h_in).abs() < 1e-4, "{label}: hue/chroma shifted");
        if c != colour(0, 4) {
            assert_eq!(trim_out, kind(PLASTER, colour(0, 4)), "{label}: red trim must stay intact");
        }
    }
    for hue in 0..24u8 {
        for tone in [3u8, 4, 5] {
            let mut rows = street(1, 0, 4);
            rows[0].wall = kind(PLASTER, colour(hue, tone)) as i32;
            rows[0].trim |= 1 << 16;
            let out = walls(&pack(&rows))[0].0;
            assert_eq!(tone_of(out), (hue, tone), "vibrant hue {hue} tone {tone} must stay exact");
            let (_, c_out, _) = palette_oklab_lch((out >> 8) as u8);
            let min_c = if tone == 5 { 0.06 } else { 0.08 };
            assert!(c_out >= min_c, "hue {hue} tone {tone} stayed vivid (C={c_out:.4} < {min_c})");
        }
    }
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
        let (off, on) = (raw_walls(&rows), walls(&bytes));
        let (b, a) = (same_hue_pairs(&off), same_hue_pairs(&on));
        println!("hue {hue}: pairs sharing a hue {b} before, {a} after");
        assert_eq!(b, 59, "every neighbour pair shares hue {hue} to begin with");
        assert!(a * 10 <= b, "hue {hue}: {a} of {b} pairs still share a hue");
        before += b;
        after += a;
        for (x, y) in off.iter().zip(&on) {
            assert_eq!(tone_of(y.0).1, 0, "hue {hue} nudged lot must keep tone 0");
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
    let (wa, wb, whole) = (walls(&pack(&a)), walls(&pack(&b)), walls(&pack(&all)));
    // Lots 30..60 are in both; each is compared with the whole street, from at least `NUDGE_ROUNDS` in.
    for i in 30 + NUDGE_ROUNDS..60 - NUDGE_ROUNDS {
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
        let on = walls(&pack(&rows));
        for (i, (r, w)) in rows.iter().zip(&on).enumerate() {
            let h = tone_of(w.0).0;
            if i % 2 == 0 {
                assert_eq!(h, hue, "lot {i}: a measured wall keeps hue {hue}");
            } else {
                assert!(!style_c_off_plate(h), "lot {i}: guessed hue {hue} drawn in the off-plate {h}");
                assert!(hue_gap(h, style_c_in_family(hue, [0, 1, 7][i % 3])) <= 2, "lot {i}: guessed hue {hue} became {h}");
            }
            assert_eq!(tone_of(w.0).1, [0, 1, 7][i % 3], "lot {i}: wall {} must keep its truthful tone", r.wall);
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
            let on = walls(&pack(&rows));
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
    let (off, on) = (raw_walls(&rows), walls(&bytes));
    for i in 1..5 {
        assert_eq!(on[i], off[i], "lot {i}");
    }
}

#[test]
fn style_on_trim_stays_unless_it_would_match_the_wall() {
    let mut rows = street(3, 0, 6);
    rows[0].wall = kind(PLASTER, colour(4, 0)) as i32; // remaps to cerulean tone 0
    rows[0].trim = kind(PLASTER, colour(13, 0)) as i32; // the colour the wall is about to take
    rows[1].wall = kind(PLASTER, colour(2, 1)) as i32;
    rows[1].trim = kind(PLASTER, colour(10, 2)) as i32;
    rows[2].wall = kind(PLASTER, grey(3)) as i32;
    rows[2].trim = kind(PLASTER, WHITE) as i32;
    let got = walls(&pack(&rows));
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
    let fine = walls(&pack(&rows));
    let kinds: Vec<Kind> = (0..21 * 21).map(|i| rows[i % rows.len()].wall as Kind).collect();
    let bytes = coarse(&kinds);
    let raw = read_bay1(&bytes, false).expect("coarse reads").walls;
    let ptr = room(bytes.len());
    // SAFETY: `room(bytes.len())` allocates a contiguous buffer of `bytes.len()` bytes.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()); }
    let n = cook(false);
    assert!(n > 0, "cooks");
    // SAFETY: `cooked_ptr()` points to `n` bytes produced by `cook`.
    let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), n as usize) }.to_vec();
    let back = read(&cooked).expect("BAYC read").walls;
    assert_eq!(raw, back, "a cooked coarse pack agrees with the raw one");
    for (i, w) in raw.iter().enumerate() {
        assert_eq!(*w, fine[i % rows.len()].0, "sample {i}: coarse and fine walls differ");
    }
}

/// From 3.2 m a cell on, a house is only the samples of the coarse tile. Those its walls run through are taken off as it is
/// loaded, for the house itself to stand there: of a home three samples wide one was left in the distance (#2844).
#[test]
fn a_generated_house_stands_in_cells_too_coarse_for_its_walls() {
    // One 16 m wide and one of 6 m, in a tile of the whole city that was made from them.
    let lots = [[60, 60, 160, 160], [240, 200, 60, 160]];
    let mut bytes = coarse(&[kind(PLASTER, colour(4, 1)); 21 * 21]);
    let n = 21 * 21;
    let (tops, classes) = (64 + 11 * 11 * 2, 64 + 11 * 11 * 2 + n * 2);
    for i in 0..n {
        let [x, z] = [i % 21, i / 21].map(|c| c as i32 * 20 + 10);
        let built = lots.iter().any(|&[a, b, wide, deep]| x > a && x < a + wide && z > b && z < b + deep);
        bytes[classes + i] = if built { YARD | BUILT } else { YARD };
        bytes[tops + i * 2..][..2].copy_from_slice(&if built { 120i16 } else { NONE }.to_le_bytes());
    }
    let sites = lots.map(|[x, z, wide, deep]| {
        let mut site = crate::houses::Site::level([x * 10, z * 10], 0, 20);
        (site.width, site.depth) = (wide as i16 * 4, deep as i16 * 4);
        site
    });
    let mut whole = PlaceRules::default().encode_wrl1();
    whole.extend(crate::houses::record::encode(&sites));
    let give = |b: &[u8]| STATE.with(|st| *st.room.borrow_mut() = b.to_vec());
    let roof = |x, z, size| STATE.with(|st| match column(&st.packs.borrow(), x, z, size).what { What::Mass(roof, ..) => roof, _ => 0 });
    for (made_from_them, cooked) in [(false, false), (true, false), (true, true)] {
        reset();
        landmarks(true);
        give(&whole);
        assert_eq!(load_rules(), 0);
        bytes[60] = if made_from_them { 3 } else { 1 };
        give(&bytes);
        if cooked {
            let n = cook(false);
            // SAFETY: `cooked_ptr()` points to `n` bytes produced by `cook`.
            give(unsafe { std::slice::from_raw_parts(cooked_ptr(), n as usize) });
        }
        assert_eq!(load(), 1);
        let far = if made_from_them { 120 } else { 0 };
        for size in [32, 64] {
            assert_eq!(roof(140, 140, size), 120, "the middle of the big one");
            assert_eq!([roof(70, 140, size), roof(250, 290, size), roof(290, 290, size)], [far; 3], "the walls, {size}");
            assert_eq!(roof(45, 140, size), 0, "the yard beside it");
        }
        assert_eq!([roof(70, 140, 16), roof(250, 290, 16)], [0; 2], "the houses themselves stand there");
        // The houses gone, the tile is as it came.
        give(&PlaceRules::default().encode_wrl1());
        assert_eq!(load_rules(), 0);
        assert_eq!([roof(70, 140, 16), roof(250, 290, 32)], [120; 2]);
    }
    reset();
}

#[test]
fn style_on_cooked_pack_carries_the_same_walls() {
    let rows = street(10, 0, 3);
    let bytes = pack(&rows);
    let raw = read_bay1(&bytes, false).expect("raw").buildings.iter().map(|b| (b.wall, b.trim)).collect::<Vec<_>>();
    let ptr = room(bytes.len());
    // SAFETY: `room(bytes.len())` allocates a contiguous buffer of `bytes.len()` bytes.
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()); }
    let n = cook(false);
    assert!(n > 0, "cooks");
    // SAFETY: `cooked_ptr()` points to `n` bytes produced by `cook`.
    let cooked = unsafe { std::slice::from_raw_parts(cooked_ptr(), n as usize) }.to_vec();
    let back = read(&cooked).expect("BAYC read").buildings.iter().map(|b| (b.wall, b.trim)).collect::<Vec<_>>();
    assert_eq!(raw, back);
    assert_ne!(raw, raw_walls(&rows), "wall colour rules changed the guessed walls");
}