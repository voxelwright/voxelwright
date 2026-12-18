//! What an installed bundle says a cell is painted, for recon/check_paints.py. It reads the pack the game loads, with the
//! decoder the game uses: `paints landmarks.bin` answers each `id x y z` on stdin (cells from the pack's corner) with
//! `material tint paint`, paint -1 where the pack has none of its own for that cell.
use std::io::{self, BufWriter, Read, Write};
use village_core::{bay::wall_paints::MATERIALS, landmarks};

fn main() {
    let path = std::env::args().nth(1).expect("usage: paints landmarks.bin < cells");
    let packs = landmarks::decode_any(&std::fs::read(path).unwrap()).expect("not a landmark bundle");
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let mut out = BufWriter::new(io::stdout().lock());
    for line in input.lines() {
        let [id, x, y, z] = std::array::from_fn(|i| line.split(' ').nth(i).unwrap().parse::<i32>().unwrap());
        let pack = packs.iter().find(|p| p.id == id as u32).expect("no such pack");
        let kind = pack.volume_for_step(1).unwrap().sample_voxel(x, y, z);
        let finish = &pack.finish;
        let held = MATERIALS >> (kind & 15) & 1 != 0 && finish.columns.binary_search_by_key(&((x | z << 10) as u32), |c| c[0]).is_ok_and(|i| {
            let span = finish.columns[i][1];
            (span & 1023..=span >> 10).contains(&(y as u32))
        });
        let paint = finish.paints.iter().find(|p| held && p[0] == u32::from(kind >> 8)).map_or(-1, |p| i64::from(p[1]));
        writeln!(out, "{} {} {paint}", kind & 15, kind >> 8).unwrap();
    }
}
