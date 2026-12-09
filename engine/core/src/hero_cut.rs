//! Binary Potts moves for deterministic multi-label alpha expansion.
use std::collections::VecDeque;

const EPSILON: f64 = 1.0e-10;
const NO_ARC: u32 = u32::MAX;
const LABELS: [u8; 6] = [0, 1, 2, 3, 4, 6];

#[derive(Clone, Copy)]
pub(crate) struct Boundary {
    pub faces: [u32; 2],
    pub weight: f64,
}

struct Arc {
    target: u32,
    next: u32,
    capacity: f64,
}

struct Cut {
    heads: Vec<u32>,
    arcs: Vec<Arc>,
}

impl Cut {
    fn new(nodes: usize) -> Self {
        Self {
            heads: vec![NO_ARC; nodes],
            arcs: Vec::new(),
        }
    }

    fn add(&mut self, u: usize, v: usize, forward: f64, reverse: f64) {
        if forward <= EPSILON && reverse <= EPSILON {
            return;
        }
        self.arcs.push(Arc {
            target: v as u32,
            next: self.heads[u],
            capacity: forward,
        });
        self.heads[u] = (self.arcs.len() - 1) as u32;
        self.arcs.push(Arc {
            target: u as u32,
            next: self.heads[v],
            capacity: reverse,
        });
        self.heads[v] = (self.arcs.len() - 1) as u32;
    }

    fn push(&mut self, edge: u32, amount: f64) {
        self.arcs[edge as usize].capacity -= amount;
        self.arcs[(edge ^ 1) as usize].capacity += amount;
    }

    fn distances(&self, source: usize, sink: usize, level: &mut [usize]) {
        let unreachable = 2 * level.len() + 1;
        level.fill(unreachable);
        level[sink] = 0;
        let mut queue = VecDeque::from([sink]);
        while let Some(u) = queue.pop_front() {
            let mut edge = self.heads[u];
            while edge != NO_ARC {
                let arc = &self.arcs[edge as usize];
                let v = arc.target as usize;
                if v != source
                    && level[v] == unreachable
                    && self.arcs[(edge ^ 1) as usize].capacity > EPSILON
                {
                    level[v] = level[u] + 1;
                    queue.push_back(v);
                }
                edge = arc.next;
            }
        }
        level[source] = level.len();
        // Residual vertices disconnected from the sink discharge back to the
        // source. Preserve their distance to it during global relabeling.
        queue.push_back(source);
        while let Some(u) = queue.pop_front() {
            let mut edge = self.heads[u];
            while edge != NO_ARC {
                let arc = &self.arcs[edge as usize];
                let v = arc.target as usize;
                if level[v] == unreachable && self.arcs[(edge ^ 1) as usize].capacity > EPSILON {
                    level[v] = level[u] + 1;
                    queue.push_back(v);
                }
                edge = arc.next;
            }
        }
    }

    /// FIFO push-relabel with global relabeling. Use an explicit queue so a
    /// long residual path cannot exhaust the Wasm stack.
    fn source_side(mut self, source: usize, sink: usize) -> Vec<bool> {
        let count = self.heads.len();
        let mut level = vec![0; count];
        let mut excess = vec![0.0; count];
        let mut active = VecDeque::new();
        let mut edge = self.heads[source];
        while edge != NO_ARC {
            let arc = &self.arcs[edge as usize];
            let (v, next, capacity) = (arc.target as usize, arc.next, arc.capacity);
            if capacity > EPSILON {
                if excess[v] <= EPSILON && v != sink {
                    active.push_back(v);
                }
                excess[v] += capacity;
                self.push(edge, capacity);
            }
            edge = next;
        }
        self.distances(source, sink, &mut level);
        let mut current = self.heads.clone();
        let mut scanned = 0;
        while let Some(u) = active.pop_front() {
            while excess[u] > EPSILON {
                let e = current[u];
                if e == NO_ARC {
                    let mut min = usize::MAX;
                    let mut e = self.heads[u];
                    while e != NO_ARC {
                        let arc = &self.arcs[e as usize];
                        if arc.capacity > EPSILON {
                            min = min.min(level[arc.target as usize]);
                        }
                        e = arc.next;
                        scanned += 1;
                    }
                    if min == usize::MAX {
                        break;
                    }
                    level[u] = min + 1;
                    current[u] = self.heads[u];
                    continue;
                }
                let arc = &self.arcs[e as usize];
                let v = arc.target as usize;
                scanned += 1;
                if arc.capacity <= EPSILON || level[u] != level[v] + 1 {
                    current[u] = arc.next;
                    continue;
                }
                let amount = excess[u].min(arc.capacity);
                if excess[v] <= EPSILON && v != source && v != sink && amount > EPSILON {
                    active.push_back(v);
                }
                excess[u] -= amount;
                excess[v] += amount;
                self.push(e, amount);
            }
            if scanned > 4 * self.arcs.len() {
                self.distances(source, sink, &mut level);
                current.copy_from_slice(&self.heads);
                scanned = 0;
            }
        }

        let mut reachable = vec![false; count];
        reachable[source] = true;
        let mut queue = VecDeque::from([source]);
        while let Some(u) = queue.pop_front() {
            let mut edge = self.heads[u];
            while edge != NO_ARC {
                let arc = &self.arcs[edge as usize];
                let v = arc.target as usize;
                if arc.capacity > EPSILON && !reachable[v] {
                    reachable[v] = true;
                    queue.push_back(v);
                }
                edge = arc.next;
            }
        }
        reachable
    }
}

fn energy(labels: &[u8], unary: &[[f64; 7]], borders: &[Boundary]) -> f64 {
    let cost: f64 = labels
        .iter()
        .zip(unary)
        .map(|(&label, row)| row[label as usize])
        .sum();
    cost + borders
        .iter()
        .filter_map(|b| {
            let [u, v] = b.faces.map(|i| labels[i as usize]);
            (u != v).then_some(b.weight)
        })
        .sum::<f64>()
}

pub(crate) fn expand(unary: &[[f64; 7]], borders: &[Boundary], seeds: &[u8]) -> Vec<u8> {
    let n = unary.len();
    let mut labels: Vec<_> = seeds
        .iter()
        .zip(unary)
        .map(|(&seed, row)| {
            if LABELS.contains(&seed) {
                seed
            } else {
                LABELS
                    .into_iter()
                    .min_by(|&a, &b| row[a as usize].total_cmp(&row[b as usize]))
                    .unwrap_or(0)
            }
        })
        .collect();
    let mut last = energy(&labels, unary, borders);

    loop {
        let mut improved = false;
        for alpha in LABELS {
            let mut delta: Vec<_> = labels
                .iter()
                .zip(unary)
                .map(|(&current, row)| row[alpha as usize] - row[current as usize])
                .collect();
            let can_move = |i: usize| seeds[i] == u8::MAX && labels[i] != alpha;
            let mut cut = Cut::new(n + 2);
            for border in borders {
                let [u, v] = border.faces.map(|i| i as usize);
                let here = labels[u];
                let there = labels[v];
                let w = border.weight;
                let e00 = if here == there { 0.0 } else { w };
                let e01 = if here == alpha { 0.0 } else { w };
                let e10 = if there == alpha { 0.0 } else { w };
                match (can_move(u), can_move(v)) {
                    (true, true) => {
                        let coupling = (e01 + e10 - e00) * 0.5;
                        cut.add(u, v, coupling, coupling);
                        delta[u] += e10 - e00 - coupling;
                        delta[v] += e01 - e00 - coupling;
                    }
                    (true, false) => delta[u] += e10 - e00,
                    (false, true) => delta[v] += e01 - e00,
                    (false, false) => (),
                }
            }
            let source = n;
            let sink = n + 1;
            for (i, &d) in delta.iter().enumerate() {
                if can_move(i) {
                    if d > 0.0 {
                        cut.add(source, i, d, 0.0);
                    } else {
                        cut.add(i, sink, -d, 0.0);
                    }
                }
            }
            let retained = cut.source_side(source, sink);
            let proposed: Vec<_> = labels
                .iter()
                .enumerate()
                .map(|(i, &label)| {
                    if can_move(i) && !retained[i] {
                        alpha
                    } else {
                        label
                    }
                })
                .collect();
            let score = energy(&proposed, unary, borders);
            if score < last - EPSILON {
                labels = proposed;
                last = score;
                improved = true;
            }
        }
        if !improved {
            return labels;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn residual_cut_matches_enumeration() {
        let mut rng = 123u32;
        for _ in 0..32 {
            let mut cut = Cut::new(7);
            let mut edges = Vec::new();
            for u in 0..7 {
                for v in u + 1..7 {
                    rng = rng.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    let uv = f64::from((rng >> 24) & 7);
                    let vu = f64::from((rng >> 16) & 7);
                    cut.add(u, v, uv, vu);
                    edges.push((u, v, uv, vu));
                }
            }
            let cost = |side: &[bool]| {
                edges
                    .iter()
                    .map(|&(u, v, uv, vu)| match (side[u], side[v]) {
                        (true, false) => uv,
                        (false, true) => vu,
                        _ => 0.0,
                    })
                    .sum::<f64>()
            };
            let best = (0..32)
                .map(|pattern| {
                    let side = std::array::from_fn::<_, 7, _>(|i| {
                        i == 0 || (i < 6 && pattern & (1 << (i - 1)) != 0)
                    });
                    cost(&side)
                })
                .fold(f64::INFINITY, f64::min);
            assert_eq!(cost(&cut.source_side(0, 6)), best);
        }
    }

    #[test]
    fn alpha_expansion_respects_hard_seeds_and_weak_boundaries() {
        let mut unary = [[10.0; 7]; 4];
        for row in &mut unary {
            row[1] = 2.0;
            row[2] = 0.0;
        }
        let edges = [
            Boundary {
                faces: [0, 1],
                weight: 4.0,
            },
            Boundary {
                faces: [1, 2],
                weight: 0.1,
            },
            Boundary {
                faces: [2, 3],
                weight: 4.0,
            },
        ];
        assert_eq!(expand(&unary, &edges, &[1, 255, 255, 2]), [1, 1, 2, 2]);
    }
}
