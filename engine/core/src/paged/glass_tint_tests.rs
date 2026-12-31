use super::*;
use crate::{
    Scratch,
    kinds::{self, BRICK, CHARGED, CONCRETE, FINE, GLASS, POLISHED, RUBBLE, WOOD},
};

fn seed_sector(store: &mut Store, key: Key, k: Kind) {
    let mut pkt = Vec::new();
    encode_sector(key, &[u32::from(k)], None, true, &mut pkt).unwrap();
    pkt[2] = store.revision + 1;
    pkt[3] = store.ack;
    store.apply(&pkt).unwrap();
}

fn apply_brick(store: &mut Store, key: Key, id: usize, cells: &[Kind; 64], attrs: Option<&[u32; 64]>) {
    let mut pkt = vec![MAGIC, VERSION, store.revision + 1, store.ack, 1, key.x as u32, key.y as u32, key.z as u32, key.level, 0, 1];
    encode_brick_with_attrs(id, cells, attrs, &[0; 64], &[], &mut pkt).unwrap();
    store.apply(&pkt).unwrap();
}

fn cell_at(store: &Store, key: Key, p: [usize; 3]) -> Kind {
    store.active[&key].sector.cell(&store.arena, brick_id(p.map(|v| v / 4)), lane(p))
}

fn attr_at(store: &Store, key: Key, p: [usize; 3]) -> u32 {
    store.active[&key].sector.attr(&store.arena, brick_id(p.map(|v| v / 4)), lane(p))
}

#[test]
fn glass_tint_resident_edit_survivors_cascade_l0_to_l3_retire_and_evict() {
    let mut store = Store::new(2 << 20);
    let key = |level| Key { x: 0, y: 0, z: 0, level };
    for l in 0..=3 {
        seed_sector(&mut store, key(l), 0);
    }

    let glass_k = kinds::kind(GLASS, 248);
    let glass_tint_a = surface::surface(kinds::kind(GLASS, 210));
    let other_glass_k = kinds::kind(GLASS, 250);
    let concrete_k = kinds::kind(CONCRETE, 10);
    let wood_k = kinds::kind(WOOD, 20);

    // Fill all 64 cells of brick 0 with tinted glass so L1/L2/L3 parent cell (0,0,0) gets tinted glass.
    let cells = [glass_k; 64];
    let attrs = [glass_tint_a; 64];
    apply_brick(&mut store, key(0), 0, &cells, Some(&attrs));

    for l in 0..=2 {
        assert_eq!(cell_at(&store, key(l), [0, 0, 0]), glass_k, "initial L{l} kind");
        assert_eq!(attr_at(&store, key(l), [0, 0, 0]), glass_tint_a, "initial L{l} tint attr");
    }
    assert_eq!(store.advance(64), Ok(1));
    assert_eq!(cell_at(&store, key(3), [0, 0, 0]), glass_k, "initial L3 kind");
    assert_eq!(attr_at(&store, key(3), [0, 0, 0]), glass_tint_a, "initial L3 tint attr");

    let mut scratch = Scratch::new();
    let mut pkt = Vec::new();

    // Edit 1: overwrite (0,0,0) with CONCRETE -> changed cell drops tint, untouched survivors + L1..L3 keep tint.
    store
        .mutate(1, 0, &mut scratch, &[1, 1, 0, 1, 0, 0, i32::from(concrete_k)], &mut pkt)
        .unwrap();
    assert_eq!(cell_at(&store, key(0), [0, 0, 0]), concrete_k);
    assert_eq!(attr_at(&store, key(0), [0, 0, 0]), surface::surface(concrete_k));
    assert_eq!(cell_at(&store, key(0), [1, 0, 0]), glass_k);
    assert_eq!(attr_at(&store, key(0), [1, 0, 0]), glass_tint_a);
    for l in 1..=2 {
        assert_eq!(cell_at(&store, key(l), [0, 0, 0]), glass_k, "post-edit L{l} kind");
        assert_eq!(attr_at(&store, key(l), [0, 0, 0]), glass_tint_a, "post-edit L{l} tint attr");
    }
    assert_eq!(store.advance(64), Ok(1));
    assert_eq!(cell_at(&store, key(3), [0, 0, 0]), glass_k);
    assert_eq!(attr_at(&store, key(3), [0, 0, 0]), glass_tint_a);

    // Edit 2: overwrite (1,0,0) with untinted GLASS(250) -> changed cell MUST NOT inherit tint 210.
    store
        .mutate(2, 0, &mut scratch, &[1, 1, 1, 2, 0, 0, i32::from(other_glass_k)], &mut pkt)
        .unwrap();
    assert_eq!(cell_at(&store, key(0), [1, 0, 0]), other_glass_k);
    assert_eq!(attr_at(&store, key(0), [1, 0, 0]), surface::surface(other_glass_k));
    assert_eq!(attr_at(&store, key(0), [0, 0, 1]), glass_tint_a);
    assert_eq!(attr_at(&store, key(1), [0, 0, 0]), glass_tint_a);

    // Edit 3: removable cover group 7 on (0,0,1) -> WOOD, then retire group 7 -> restores tint on L0 and L1.
    store
        .mutate(3, 7, &mut scratch, &[1, 1, 0, 1, 0, 1, i32::from(wood_k)], &mut pkt)
        .unwrap();
    assert_eq!(cell_at(&store, key(0), [0, 0, 1]), wood_k);
    assert_eq!(attr_at(&store, key(0), [0, 0, 1]), surface::surface(wood_k));
    store.retire(4, 7, &mut pkt).unwrap();
    assert_eq!(cell_at(&store, key(0), [0, 0, 1]), glass_k);
    assert_eq!(attr_at(&store, key(0), [0, 0, 1]), glass_tint_a);
    assert_eq!(attr_at(&store, key(1), [0, 0, 0]), glass_tint_a);

    // Evict and re-seed L0 and L1 -> Overlay::restore must preserve both edits and tinted survivors.
    store.remove(key(0));
    store.remove(key(1));
    seed_sector(&mut store, key(0), 0);
    seed_sector(&mut store, key(1), 0);
    assert_eq!(cell_at(&store, key(0), [0, 0, 0]), concrete_k);
    assert_eq!(attr_at(&store, key(0), [0, 0, 0]), surface::surface(concrete_k));
    assert_eq!(cell_at(&store, key(0), [1, 0, 0]), other_glass_k);
    assert_eq!(attr_at(&store, key(0), [1, 0, 0]), surface::surface(other_glass_k));
    assert_eq!(attr_at(&store, key(0), [0, 0, 1]), glass_tint_a);
    assert_eq!(cell_at(&store, key(1), [0, 0, 0]), glass_k);
    assert_eq!(attr_at(&store, key(1), [0, 0, 0]), glass_tint_a);
}

#[test]
fn glass_tint_cold_l0_mutation_and_cold_l1_prefilter_preserve_survivors_and_skip_changed() {
    super::super::pristine::open(16 << 20);
    let mut store = Store::new(2 << 20);
    let l0 = Key { x: 0, y: 0, z: 0, level: 0 };
    let l1 = Key { x: 0, y: 0, z: 0, level: 1 };
    let l2 = Key { x: 0, y: 0, z: 0, level: 2 };
    seed_sector(&mut store, l1, 0);
    seed_sector(&mut store, l2, 0);

    let glass_k = kinds::kind(GLASS, 249);
    let glass_tint_a = surface::surface(kinds::kind(GLASS, 180));
    let sib_glass_k = kinds::kind(GLASS, 252);
    let sib_tint_a = surface::surface(kinds::kind(GLASS, 130));
    let other_glass_k = kinds::kind(GLASS, 251);
    let concrete_k = kinds::kind(CONCRETE, 12);

    // Seed pristine cache for COLD L0 (not resident, not in overlay):
    // - brick 0 (bx=0,by=0,bz=0): all 64 cells tinted glass 249 (tint 180)
    // - sibling brick 1 (bx=1,by=0,bz=0): all 64 cells tinted glass 252 (tint 130)
    let mut seed_s = Scratch::new();
    seed_s.start(l0.x, l0.y, l0.z, 0);
    let sib_id = brick_id([1, 0, 0]);
    for bit in 0..64 {
        let i0 = super::super::mutation::index(0, bit);
        seed_s.cells[i0] = glass_k;
        seed_s.set_glass_tint(i0, 180);
        let i1 = super::super::mutation::index(sib_id, bit);
        seed_s.cells[i1] = sib_glass_k;
        seed_s.set_glass_tint(i1, 130);
    }
    super::super::pristine::seed_for_test(l0, &seed_s);

    // Cold L0 edit #1 (pristine-only path: dirty_xz != 0 AND sib_xz != 0 -> cold_l1 + PRE_FILTERED_ATTRS).
    // Overwrite (0,0,0) with untinted GLASS(251) while brick 0 survivors and untouched sibling brick 1 stay tinted.
    let mut scratch = Scratch::new();
    let mut pkt = Vec::new();
    store
        .mutate(1, 0, &mut scratch, &[1, 1, 0, 1, 0, 0, i32::from(other_glass_k)], &mut pkt)
        .unwrap();

    // Verify cold L0 overlay brick 0: bit 0 dropped tint, bit 1 kept tint 180.
    let ov0 = store.overlay.sectors[&l0].get(&0).unwrap();
    assert_eq!(ov0.cells[0], other_glass_k);
    assert_eq!(ov0.attr_at(0), surface::surface(other_glass_k));
    assert_eq!(ov0.cells[1], glass_k);
    assert_eq!(ov0.attr_at(1), glass_tint_a);

    // Verify resident L1 (fed by cold_l1 + PRE_FILTERED_ATTRS) preserved BOTH brick 0 survivors AND sibling brick 1!
    assert_eq!(cell_at(&store, l1, [0, 0, 0]), glass_k);
    assert_eq!(attr_at(&store, l1, [0, 0, 0]), glass_tint_a);
    assert_eq!(cell_at(&store, l1, [2, 0, 0]), sib_glass_k);
    assert_eq!(attr_at(&store, l1, [2, 0, 0]), sib_tint_a);
    // Verify resident L2 preserved tint from L1.
    assert_eq!(cell_at(&store, l2, [0, 0, 0]), glass_k);
    assert_eq!(attr_at(&store, l2, [0, 0, 0]), glass_tint_a);

    // Cold L0 edit #2 with L1 ALSO cold (evict L1 -> cold_l1 stages into staged[l1], L2 reads staged[l1]).
    let mut empty_l1 = Scratch::new();
    empty_l1.start(l1.x, l1.y, l1.z, 1);
    super::super::pristine::seed_for_test(l1, &empty_l1);
    store.remove(l1);
    store
        .mutate(2, 0, &mut scratch, &[1, 1, 1, 2, 0, 0, i32::from(concrete_k)], &mut pkt)
        .unwrap();
    assert_eq!(cell_at(&store, l2, [0, 0, 0]), glass_k);
    assert_eq!(attr_at(&store, l2, [0, 0, 0]), glass_tint_a);
    // Re-seed L1: Overlay::restore must restore both tinted halves of L1 brick 0.
    seed_sector(&mut store, l1, 0);
    assert_eq!(attr_at(&store, l1, [0, 0, 0]), glass_tint_a);
    assert_eq!(attr_at(&store, l1, [2, 0, 0]), sib_tint_a);

    // Cold L0 edit #3 with Edit::Fine (hits cold+fine path: pristine::fill -> Image::read -> cold_l1 from Scratch/patches/saved).
    seed_s.finer = true;
    super::super::pristine::seed_for_test(l0, &seed_s);
    scratch.finer = true;
    // Quarter-cell fine edit inside cell (2,0,0) (brick 0, bit 2): fx in 8..10, fy=0, fz=0 -> CONCRETE.
    store
        .mutate(3, 0, &mut scratch, &[3, 1, 8, 10, 0, 0, i32::from(concrete_k)], &mut pkt)
        .unwrap();
    let ov0_fine = store.overlay.sectors[&l0].get(&0).unwrap();
    assert_ne!(ov0_fine.cells[2] & FINE, 0, "cell (2,0,0) must become FINE");
    assert_eq!(ov0_fine.attr_at(2), surface::surface(ov0_fine.cells[2]), "changed FINE cell must drop tint");
    assert_eq!(ov0_fine.attr_at(3), glass_tint_a, "untouched glass cell in same brick must keep tint");
    assert_eq!(attr_at(&store, l1, [0, 0, 0]), glass_tint_a, "L1 must keep tint on cold+fine prefilter");
    assert_eq!(attr_at(&store, l1, [1, 0, 0]), glass_tint_a, "L1 sub-block with 1 FINE edit and 7 tinted survivors must keep tint");
    assert_eq!(attr_at(&store, l1, [2, 0, 0]), sib_tint_a, "L1 sibling brick from Scratch must keep tint on cold+fine prefilter");

    super::super::pristine::open(16 << 20);
}

#[test]
fn glass_tint_filter_flags_ties_and_untinted_stock_unchanged() {
    use super::super::mutation::glass_tint_attr;

    let glass_248 = kinds::kind(GLASS, 248);
    let glass_210_a = surface::surface(kinds::kind(GLASS, 210));
    let glass_180_a = surface::surface(kinds::kind(GLASS, 180));
    let concrete_k = kinds::kind(CONCRETE, 10);

    // 1. Flag audit on `glass_tint_attr`:
    assert_eq!(glass_tint_attr(glass_248, 210), Some(glass_210_a));
    assert_eq!(glass_tint_attr(glass_248 | RUBBLE, 210), Some(surface::surface(kinds::kind(GLASS, 210) | RUBBLE)));
    assert_eq!(glass_tint_attr(glass_248 | CHARGED | POLISHED, 210), Some(surface::surface(kinds::kind(GLASS, 210) | POLISHED)));
    assert_eq!(glass_tint_attr(glass_248 | FINE, 210), Some(glass_210_a), "a window cut in quarter cells keeps its building's coat");
    assert_eq!(glass_tint_attr(concrete_k | FINE, 210), None, "a finely cut wall is no window");
    assert_eq!(crate::paged::mutation::glass_tint_attr(kinds::kind(GLASS, 242), 210), None, "legacy upper window 242 must stay untinted");
    assert_eq!(glass_tint_attr(concrete_k, 210), None);
    assert_eq!(glass_tint_attr(glass_248, 0), None);
    assert_eq!(glass_tint_attr(glass_248, 242), None);

    // 2. Stock / untinted resident bricks with unrelated flags (RUBBLE, CHARGED, POLISHED, legacy GLASS 242/248)
    //    must decode with `attrs == None` and filter to `attrs == None` (stock scenes untouched).
    let mut arena = Arena::new(1 << 20);
    let mut stock_cells = [0 as Kind; 64];
    stock_cells[0] = concrete_k;
    stock_cells[1] = kinds::kind(BRICK, 14) | RUBBLE;
    stock_cells[2] = kinds::kind(GLASS, 242);
    stock_cells[3] = glass_248;
    stock_cells[4] = kinds::kind(GLASS, 250) | CHARGED | POLISHED;
    let mut data = Vec::new();
    encode_brick(0, &stock_cells, &[0; 64], &[], &mut data).unwrap();
    let (stock_sec, _) = sector::build(&mut arena, Sector::default(), &mut data.as_slice(), 1).unwrap();
    let (dec_cells, dec_attrs) = read_sector_brick(stock_sec, &arena, 0);
    assert_eq!(dec_cells, stock_cells);
    assert_eq!(dec_attrs, None, "untinted brick with flags must decode with attrs = None");
    let (_, filt_attrs) = Store::filter(0, |b| read_sector_brick(stock_sec, &arena, b));
    assert_eq!(filt_attrs, None, "stock filter must produce attrs = None");

    // 3. Winner / loser / tie / majority attr behavior in Store::filter:
    // - Sub-block 0 (lanes 0,1,4,5,16,17,20,21): 2x CONCRETE vs 1x tinted GLASS(248) -> CONCRETE wins, NO tint bleed!
    // - Sub-block 1 (starts=2 -> lanes 2,3,6,7,18,19,22,23): 1x untinted edited GLASS(248) + 3x tinted GLASS(248) -> majority keeps tint 210!
    // - Sub-block 2 (starts=8 -> lanes 8,9,12,13,24,25,28,29): 1x tint 210 + 1x tint 180 -> lane-order tie picks tint 210!
    // - Sub-block 3 (starts=10): 2x tinted RUBBLE GLASS(248) -> preserves RUBBLE attr!
    let mut mixed_cells = [0 as Kind; 64];
    let mut mixed_attrs = [0u32; 64];
    mixed_cells[0] = concrete_k;
    mixed_attrs[0] = surface::surface(concrete_k);
    mixed_cells[1] = concrete_k;
    mixed_attrs[1] = surface::surface(concrete_k);
    mixed_cells[4] = glass_248;
    mixed_attrs[4] = glass_210_a;

    mixed_cells[2] = glass_248;
    mixed_attrs[2] = surface::surface(glass_248); // edited untinted lane 0
    for lane_idx in [3, 6, 7] {
        mixed_cells[lane_idx] = glass_248;
        mixed_attrs[lane_idx] = glass_210_a;
    }

    mixed_cells[8] = glass_248;
    mixed_attrs[8] = glass_210_a;
    mixed_cells[9] = glass_248;
    mixed_attrs[9] = glass_180_a;

    let rubble_glass = glass_248 | RUBBLE;
    let rubble_glass_a = surface::surface(kinds::kind(GLASS, 150) | RUBBLE);
    mixed_cells[10] = rubble_glass;
    mixed_attrs[10] = rubble_glass_a;
    mixed_cells[11] = rubble_glass;
    mixed_attrs[11] = rubble_glass_a;

    let (parent_cells, parent_attrs) = Store::filter(0, |b| {
        if b == 0 {
            (mixed_cells, Some(mixed_attrs))
        } else {
            ([0; 64], None)
        }
    });
    let pa = parent_attrs.expect("parent brick must have custom attrs for tinted winners");
    assert_eq!(parent_cells[0], concrete_k);
    assert_eq!(pa[0], surface::surface(concrete_k), "losing tinted glass must not bleed onto winning concrete");
    assert_eq!(parent_cells[1], glass_248);
    assert_eq!(pa[1], glass_210_a, "majority tinted survivors must win over 1 untinted edited lane");
    assert_eq!(parent_cells[4], glass_248);
    assert_eq!(pa[4], glass_210_a, "1v1 tint tie must break in lane order");
    assert_eq!(parent_cells[5], rubble_glass);
    assert_eq!(pa[5], rubble_glass_a, "RUBBLE flag on tinted glass must survive filter");

    // 4. If all tinted cells are overwritten so only concrete wins, parent attrs collapses back to None.
    let mut only_concrete_cells = [0 as Kind; 64];
    let mut only_concrete_attrs = [0u32; 64];
    only_concrete_cells[0] = concrete_k;
    only_concrete_attrs[0] = surface::surface(concrete_k);
    only_concrete_cells[1] = concrete_k;
    only_concrete_attrs[1] = surface::surface(concrete_k);
    only_concrete_cells[4] = glass_248;
    only_concrete_attrs[4] = glass_210_a;
    let (pc2, pa2) = Store::filter(0, |b| {
        if b == 0 {
            (only_concrete_cells, Some(only_concrete_attrs))
        } else {
            ([0; 64], None)
        }
    });
    assert_eq!(pc2[0], concrete_k);
    assert_eq!(pa2, None, "parent brick with no winning custom attrs must collapse to None");
}

/// The page reads it back so (`page/paged-bricks-wgsl.ts`, "paneBearing"): 7 bits over the material's, 3 of them glass's own.
#[test]
fn a_coat_tells_its_wall_within_a_degree() {
    for k in 0..3600 {
        let turn = k as f32 * std::f32::consts::TAU / 3600.0;
        let told = crate::scratch::coat(161, [turn.sin(), turn.cos()]);
        let attr = crate::paged::mutation::glass_tint_attr(kinds::kind(GLASS, 248), told).unwrap();
        assert_eq!(told & 255, 161);
        let code = (attr >> 20 & 127) ^ 3;
        assert!((1..=127).contains(&code), "{turn}: {code}");
        let back = (code - 1) as f32 * std::f32::consts::PI / 127.0;
        assert!((back - turn).sin().abs() < 0.0175, "{turn} came back as {back}");
    }
    assert_eq!(crate::paged::mutation::glass_tint_attr(kinds::kind(GLASS, 248), 161).unwrap() >> 20 & 127, 3, "a pane of no known wall is plain glass");
}
