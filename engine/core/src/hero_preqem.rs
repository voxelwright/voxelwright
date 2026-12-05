//! Pre-QEM hero geometry pipeline (#584): semantic island despeckling,
//! undertray flap clipping, smooth-SDF triangle slicing along 5-view semantic
//! borders and declarative panel shut-line curves, subtle physical panel gaps,
//! and feature-preserving bilateral normal-guided vertex fairing.
use std::collections::{HashMap, VecDeque};

use crate::bake::{v_cross, v_dot, v_sub};

type Point = [f32; 3];

pub(crate) const MAX_PART_ID: u8 = 31;
const WELD_SCALE: f64 = 1000.0;
const SNAP_TOL_DEFAULT: f32 = 0.12;
const MIN_SPLIT_EDGE: f32 = 0.14;
const HARD_MAX_FAIR_DISP: f32 = 0.45;

fn unit(p: Point) -> Option<Point> {
    let len = v_dot(p, p).sqrt();
    (len.is_finite() && len > 0.0).then(|| p.map(|x| x / len))
}

fn dist2(a: Point, b: Point) -> f32 {
    let d = v_sub(a, b);
    v_dot(d, d)
}

fn root(parent: &mut [u32], mut id: u32) -> u32 {
    while parent[id as usize] != id {
        parent[id as usize] = parent[parent[id as usize] as usize];
        id = parent[id as usize];
    }
    id
}

fn weld_key(p: Point) -> Option<[i32; 3]> {
    let mut key = [0i32; 3];
    for (out, &coord) in key.iter_mut().zip(&p) {
        let scaled = f64::from(coord) * WELD_SCALE;
        if !scaled.is_finite() || scaled.abs() >= f64::from(i32::MAX) - 1.0 {
            return None;
        }
        *out = (scaled + 0.5).floor() as i32;
    }
    Some(key)
}

fn fast_gauss(x2: f32, two_sigma2: f32) -> f32 {
    if two_sigma2 <= 0.0 || !x2.is_finite() {
        return 0.0;
    }
    let t = (x2 / two_sigma2).max(0.0);
    1.0 / (1.0 + t + 0.5 * t * t)
}

fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    if edge1 <= edge0 {
        return if x >= edge1 { 1.0 } else { 0.0 };
    }
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

pub(crate) struct PreMesh {
    pub points: Vec<Point>,
    pub faces: Vec<[u32; 3]>,
    pub labels: Vec<u8>,
    pub parts: Vec<u8>,
}

impl PreMesh {
    /// Weld coincident vertices identically to `hero_topology` and `hero_qem`.
    pub(crate) fn from_raw(
        positions: &[f32],
        indices: &[u32],
        labels: &[u8],
        parts: &[u8],
    ) -> Option<Self> {
        let (raw_pts, rem_p) = positions.as_chunks::<3>();
        let (raw_faces, rem_i) = indices.as_chunks::<3>();
        if !rem_p.is_empty()
            || !rem_i.is_empty()
            || raw_faces.is_empty()
            || labels.len() != raw_faces.len()
            || parts.len() != raw_faces.len()
        {
            return None;
        }
        if labels.iter().any(|&l| l > 6 || l == 5) || parts.iter().any(|&p| p > MAX_PART_ID) {
            return None;
        }
        let mut weld = HashMap::<[i32; 3], u32>::with_capacity(raw_pts.len());
        let mut remap = Vec::with_capacity(raw_pts.len());
        let mut points = Vec::with_capacity(raw_pts.len());
        for &p in raw_pts {
            let key = weld_key(p)?;
            let id = *weld.entry(key).or_insert_with(|| {
                let next = points.len() as u32;
                points.push(p);
                next
            });
            remap.push(id);
        }
        let mut faces = Vec::with_capacity(raw_faces.len());
        for &[a, b, c] in raw_faces {
            let wa = *remap.get(a as usize)?;
            let wb = *remap.get(b as usize)?;
            let wc = *remap.get(c as usize)?;
            if wa == wb || wb == wc || wc == wa {
                return None;
            }
            let cross = v_cross(
                v_sub(points[wb as usize], points[wa as usize]),
                v_sub(points[wc as usize], points[wa as usize]),
            );
            let len2 = v_dot(cross, cross);
            if !(len2 > 0.0 && len2.is_finite()) {
                return None;
            }
            faces.push([wa, wb, wc]);
        }
        Some(Self {
            points,
            faces,
            labels: labels.to_vec(),
            parts: parts.to_vec(),
        })
    }

    pub(crate) fn into_raw(self) -> (Vec<f32>, Vec<u32>, Vec<u8>, Vec<u8>) {
        let positions: Vec<f32> = self.points.into_iter().flatten().collect();
        let indices: Vec<u32> = self.faces.into_iter().flatten().collect();
        (positions, indices, self.labels, self.parts)
    }

    /// Build paired manifold edge adjacency: `((u, v), [f0, f1])` with `u < v`.
    fn paired_edges(&self) -> Vec<((u32, u32), [u32; 2])> {
        let mut map = HashMap::<(u32, u32), (u32, u8)>::with_capacity(self.faces.len() * 3 / 2);
        let mut paired = Vec::with_capacity(self.faces.len() * 3 / 2);
        for (face_idx, &[a, b, c]) in self.faces.iter().enumerate() {
            let f = face_idx as u32;
            for (u, v) in [(a, b), (b, c), (c, a)] {
                let key = if u < v { (u, v) } else { (v, u) };
                match map.get_mut(&key) {
                    None => {
                        map.insert(key, (f, 1));
                    }
                    Some(entry) => {
                        if entry.1 == 1 {
                            paired.push((key, [entry.0, f]));
                        }
                        entry.1 = entry.1.saturating_add(1);
                    }
                }
            }
        }
        paired
    }

    fn face_normals_and_areas(&self) -> (Vec<Point>, Vec<f32>) {
        let mut normals = Vec::with_capacity(self.faces.len());
        let mut areas = Vec::with_capacity(self.faces.len());
        for &[a, b, c] in &self.faces {
            let p = self.points[a as usize];
            let q = self.points[b as usize];
            let r = self.points[c as usize];
            let cr = v_cross(v_sub(q, p), v_sub(r, p));
            let len = v_dot(cr, cr).sqrt();
            if len > 0.0 && len.is_finite() {
                normals.push(cr.map(|x| x / len));
                areas.push(len * 0.5);
            } else {
                normals.push([0.0, 1.0, 0.0]);
                areas.push(0.0);
            }
        }
        (normals, areas)
    }

    /// Reassign isolated connected islands of `< min_island_tris` triangles to the
    /// dominant surrounding neighbor label (weighted by shared boundary length).
    pub(crate) fn despeckle(&mut self, min_island_tris: usize) -> usize {
        if min_island_tris <= 1 || self.faces.is_empty() {
            return 0;
        }
        let paired = self.paired_edges();
        let mut total_reassigned = 0usize;
        for _pass in 0..3 {
            let n = self.faces.len();
            let mut parent: Vec<u32> = (0..n as u32).collect();
            for &(_, [f, g]) in &paired {
                if self.labels[f as usize] == self.labels[g as usize] {
                    let rf = root(&mut parent, f);
                    let rg = root(&mut parent, g);
                    if rf != rg {
                        parent[rg as usize] = rf;
                    }
                }
            }
            let comp: Vec<usize> = (0..n).map(|i| root(&mut parent, i as u32) as usize).collect();
            let mut counts = vec![0usize; n];
            for &c in &comp {
                counts[c] += 1;
            }
            // Accumulate shared edge length to larger neighbor components first,
            // falling back to any neighboring label if surrounded only by small islands.
            let mut big_nbr = HashMap::<usize, [f64; 7]>::new();
            let mut any_nbr = HashMap::<usize, [f64; 7]>::new();
            for &((u, v), [f, g]) in &paired {
                let cf = comp[f as usize];
                let cg = comp[g as usize];
                if cf == cg {
                    continue;
                }
                let lf = self.labels[f as usize];
                let lg = self.labels[g as usize];
                if lf == lg {
                    continue;
                }
                let len = f64::from(dist2(self.points[u as usize], self.points[v as usize]).sqrt());
                for [(from_c, _from_l), (to_c, to_l)] in [[(cf, lf), (cg, lg)], [(cg, lg), (cf, lf)]] {
                    if counts[from_c] < min_island_tris {
                        any_nbr.entry(from_c).or_default()[usize::from(to_l)] += len;
                        if counts[to_c] >= min_island_tris {
                            big_nbr.entry(from_c).or_default()[usize::from(to_l)] += len;
                        }
                    }
                }
            }
            let mut changed = 0usize;
            for (face_idx, &c) in comp.iter().enumerate() {
                if counts[c] >= min_island_tris {
                    continue;
                }
                let weights = big_nbr.get(&c).or_else(|| any_nbr.get(&c));
                let Some(weights) = weights else {
                    continue;
                };
                let mut best_label = None;
                let mut best_w = 0.0f64;
                for (l, &w) in weights.iter().enumerate() {
                    if w > best_w {
                        best_w = w;
                        best_label = Some(l as u8);
                    }
                }
                if let Some(new_l) = best_label {
                    if new_l != self.labels[face_idx] {
                        self.labels[face_idx] = new_l;
                        changed += 1;
                    }
                }
            }
            total_reassigned += changed;
            if changed == 0 {
                break;
            }
        }
        total_reassigned
    }

    /// Monotonically lift downward hanging flaps below `y_floor` up to the belly plane
    /// inside each `[x_min, x_max, z_min, z_max, y_floor, feather_x, feather_z, label_override]` zone.
    /// Uses a strictly monotonic compression below `y_floor` so manifoldness and triangle
    /// orientation are preserved with zero degenerate or inverted faces.
    pub(crate) fn clip_undertray(&mut self, zones: &[[f32; 8]]) -> usize {
        if zones.is_empty() {
            return 0;
        }
        let mut lifted = 0usize;
        for zone in zones {
            let [x0, x1, z0, z1, y_floor, fx, fz, label_override] = *zone;
            if ![x0, x1, z0, z1, y_floor, fx, fz, label_override]
                .iter()
                .all(|v| v.is_finite())
            {
                continue;
            }
            let fx = fx.max(0.01);
            let fz = fz.max(0.01);
            let mut min_y = y_floor;
            for &p in &self.points {
                if p[0] >= x0 - fx
                    && p[0] <= x1 + fx
                    && p[2] >= z0 - fz
                    && p[2] <= z1 + fz
                    && p[1] < min_y
                {
                    min_y = p[1];
                }
            }
            let span = (y_floor - min_y).max(0.05);
            for p in &mut self.points {
                if p[1] >= y_floor {
                    continue;
                }
                if p[0] < x0 - fx || p[0] > x1 + fx || p[2] < z0 - fz || p[2] > z1 + fz {
                    continue;
                }
                let wx = smoothstep(x0 - fx, x0, p[0]) * (1.0 - smoothstep(x1, x1 + fx, p[0]));
                let wz = smoothstep(z0 - fz, z0, p[2]) * (1.0 - smoothstep(z1, z1 + fz, p[2]));
                let w = wx * wz;
                if w <= 0.0 {
                    continue;
                }
                // Strictly monotonic map: [min_y, y_floor] -> [y_floor - 0.04, y_floor].
                let target_y = y_floor - 0.04 * ((y_floor - p[1]) / span);
                p[1] = p[1] + w * (target_y - p[1]);
                lifted += 1;
            }
            let ov = label_override.round() as i32;
            if (0..=6).contains(&ov) && ov != 5 {
                let ov_label = ov as u8;
                for (f, &[a, b, c]) in self.faces.iter().enumerate() {
                    let pa = self.points[a as usize];
                    let pb = self.points[b as usize];
                    let pc = self.points[c as usize];
                    let cx = (pa[0] + pb[0] + pc[0]) / 3.0;
                    let cy = (pa[1] + pb[1] + pc[1]) / 3.0;
                    let cz = (pa[2] + pb[2] + pc[2]) / 3.0;
                    if cx >= x0 && cx <= x1 && cz >= z0 && cz <= z1 && cy <= y_floor + 0.20 {
                        self.labels[f] = ov_label;
                    }
                }
            }
        }
        lifted
    }

    /// Exact watertight triangle slicing along the zero-level set `phi == 0`.
    /// Splits crossed triangles `1 -> 2` or `1 -> 3` with pre-split deterministic vertex
    /// snapping so shared edges always split identically (zero T-junctions, zero slivers).
    /// Returns per-face side sign: `+1` (`phi >= 0`), `-1` (`phi <= 0`), or `0` (all zero).
    pub(crate) fn slice_scalar_field(&mut self, phi: &[f32], snap_tol: f32) -> Option<Vec<i8>> {
        if phi.len() != self.points.len() {
            return None;
        }
        let tol = snap_tol.clamp(0.02, 0.25);
        let mut val: Vec<f32> = phi
            .iter()
            .map(|&v| if !v.is_finite() || v.abs() < 1e-5 { 0.0 } else { v })
            .collect();

        // Pre-split vertex snapping prevents sliver triangles, weld-grid collisions,
        // and degenerate micro-triangles while keeping every shared welded edge 100% consistent.
        let min_edge_sq = MIN_SPLIT_EDGE * MIN_SPLIT_EDGE;
        let min_pair_sq = 0.07 * 0.07;
        let existing_keys: std::collections::HashSet<[i32; 3]> = self
            .points
            .iter()
            .filter_map(|&p| weld_key(p))
            .collect();
        for _ in 0..8 {
            let mut snap = vec![false; val.len()];
            let mut any = false;
            let edge_mid_point = |u: usize, v: usize, va: f32, vb: f32| -> Point {
                let (lo, hi, vlo, vhi) = if u < v { (u, v, va, vb) } else { (v, u, vb, va) };
                let t = (vlo / (vlo - vhi)).clamp(tol, 1.0 - tol);
                let p0 = self.points[lo];
                let p1 = self.points[hi];
                [
                    p0[0] + t * (p1[0] - p0[0]),
                    p0[1] + t * (p1[1] - p0[1]),
                    p0[2] + t * (p1[2] - p0[2]),
                ]
            };
            for &[a, b, c] in &self.faces {
                let tri = [a as usize, b as usize, c as usize];
                let mut crosses = [false; 3];
                let mut mids = [[0.0f32; 3]; 3];
                for e in 0..3 {
                    let u = tri[e];
                    let v = tri[(e + 1) % 3];
                    let va = val[u];
                    let vb = val[v];
                    if (va > 0.0 && vb < 0.0) || (va < 0.0 && vb > 0.0) {
                        crosses[e] = true;
                        let e2 = dist2(self.points[u], self.points[v]);
                        let t = va.abs() / (va.abs() + vb.abs());
                        let pm = edge_mid_point(u, v, va, vb);
                        mids[e] = pm;
                        let collides = weld_key(pm).is_none_or(|k| existing_keys.contains(&k));
                        if e2 < min_edge_sq || collides {
                            if va.abs() <= vb.abs() {
                                snap[u] = true;
                            } else {
                                snap[v] = true;
                            }
                            any = true;
                        } else if t < tol {
                            snap[u] = true;
                            any = true;
                        } else if t > 1.0 - tol {
                            snap[v] = true;
                            any = true;
                        }
                    }
                }
                let n_cross = crosses.iter().filter(|&&x| x).count();
                if n_cross == 1 {
                    let e = crosses.iter().position(|&x| x).unwrap_or(0);
                    let opp = tri[(e + 2) % 3];
                    let u = tri[e];
                    let v = tri[(e + 1) % 3];
                    let pm = mids[e];
                    let a1 = v_cross(v_sub(self.points[u], self.points[opp]), v_sub(pm, self.points[opp]));
                    let a2 = v_cross(v_sub(pm, self.points[opp]), v_sub(self.points[v], self.points[opp]));
                    if dist2(self.points[opp], pm) < min_pair_sq
                        || v_dot(a1, a1) <= 1e-10
                        || v_dot(a2, a2) <= 1e-10
                    {
                        if val[u].abs() <= val[v].abs() {
                            snap[u] = true;
                        } else {
                            snap[v] = true;
                        }
                        any = true;
                    }
                } else if n_cross == 2 {
                    let unsplit = crosses.iter().position(|&x| !x).unwrap_or(0);
                    let lone = tri[(unsplit + 2) % 3];
                    let b_idx = tri[unsplit];
                    let c_idx = tri[(unsplit + 1) % 3];
                    let m_ab = mids[(unsplit + 2) % 3];
                    let m_ca = mids[(unsplit + 1) % 3];
                    let tip = v_cross(
                        v_sub(m_ab, self.points[lone]),
                        v_sub(m_ca, self.points[lone]),
                    );
                    let q1 = v_cross(v_sub(self.points[b_idx], m_ab), v_sub(self.points[c_idx], m_ab));
                    let q2 = v_cross(v_sub(self.points[c_idx], m_ab), v_sub(m_ca, m_ab));
                    let q3 = v_cross(v_sub(self.points[b_idx], m_ab), v_sub(m_ca, m_ab));
                    let q4 = v_cross(v_sub(self.points[c_idx], self.points[b_idx]), v_sub(m_ca, self.points[b_idx]));
                    let d1 = dist2(m_ab, self.points[c_idx]);
                    let d2 = dist2(self.points[b_idx], m_ca);
                    let quad_bad = if d1 <= d2 {
                        v_dot(q1, q1) <= 1e-10 || v_dot(q2, q2) <= 1e-10
                    } else {
                        v_dot(q3, q3) <= 1e-10 || v_dot(q4, q4) <= 1e-10
                    };
                    if dist2(m_ab, m_ca) < min_pair_sq
                        || weld_key(m_ab) == weld_key(m_ca)
                        || v_dot(tip, tip) <= 1e-10
                        || quad_bad
                    {
                        snap[lone] = true;
                        any = true;
                    }
                }
            }
            if !any {
                break;
            }
            for (v, &s) in val.iter_mut().zip(&snap) {
                if s {
                    *v = 0.0;
                }
            }
        }

        // Create one canonical vertex per crossing welded edge `(lo, hi)`.
        let mut split_map = HashMap::<(u32, u32), u32>::new();
        let mut split_keys = existing_keys;
        // Also guard against two newly created split vertices landing in the same weld bucket.
        for &[a, b, c] in &self.faces {
            for (u, v) in [(a, b), (b, c), (c, a)] {
                let (lo, hi) = if u < v { (u, v) } else { (v, u) };
                let vlo = val[lo as usize];
                let vhi = val[hi as usize];
                if !((vlo > 0.0 && vhi < 0.0) || (vlo < 0.0 && vhi > 0.0)) {
                    continue;
                }
                if split_map.contains_key(&(lo, hi)) {
                    continue;
                }
                let t = (vlo / (vlo - vhi)).clamp(tol, 1.0 - tol);
                let p0 = self.points[lo as usize];
                let p1 = self.points[hi as usize];
                let mut pm = [
                    p0[0] + t * (p1[0] - p0[0]),
                    p0[1] + t * (p1[1] - p0[1]),
                    p0[2] + t * (p1[2] - p0[2]),
                ];
                if let Some(k) = weld_key(pm) {
                    if !split_keys.insert(k) {
                        // Tiny shift along the edge to separate weld buckets without changing geometry.
                        for step in [0.02f32, -0.02, 0.04, -0.04] {
                            let tt = (t + step).clamp(0.05, 0.95);
                            let cand = [
                                p0[0] + tt * (p1[0] - p0[0]),
                                p0[1] + tt * (p1[1] - p0[1]),
                                p0[2] + tt * (p1[2] - p0[2]),
                            ];
                            if let Some(ck) = weld_key(cand) {
                                if split_keys.insert(ck) {
                                    pm = cand;
                                    break;
                                }
                            }
                        }
                    }
                }
                let id = self.points.len() as u32;
                self.points.push(pm);
                split_map.insert((lo, hi), id);
            }
        }

        let face_count = self.faces.len();
        let mut new_faces = Vec::with_capacity(face_count + split_map.len() * 2);
        let mut new_labels = Vec::with_capacity(face_count + split_map.len() * 2);
        let mut new_parts = Vec::with_capacity(face_count + split_map.len() * 2);
        let mut new_sides = Vec::with_capacity(face_count + split_map.len() * 2);

        let sign_of = |x: f32| -> i8 {
            if x > 0.0 {
                1
            } else if x < 0.0 {
                -1
            } else {
                0
            }
        };

        let mut emit = |tri: [u32; 3], label: u8, part: u8, side: i8| {
            new_faces.push(tri);
            new_labels.push(label);
            new_parts.push(part);
            new_sides.push(side);
        };

        for face_idx in 0..face_count {
            let tri = self.faces[face_idx];
            let label = self.labels[face_idx];
            let part = self.parts[face_idx];
            let edge_mid = |u: u32, v: u32| -> Option<u32> {
                let key = if u < v { (u, v) } else { (v, u) };
                split_map.get(&key).copied()
            };
            let mids = [
                edge_mid(tri[0], tri[1]),
                edge_mid(tri[1], tri[2]),
                edge_mid(tri[2], tri[0]),
            ];
            let split_count = mids.iter().filter(|m| m.is_some()).count();
            match split_count {
                0 => {
                    let s = val[tri[0] as usize] + val[tri[1] as usize] + val[tri[2] as usize];
                    emit(tri, label, part, sign_of(s));
                }
                1 => {
                    // Rotate so the lone split edge is `(b, c)` with midpoint `m`, and `val[a] == 0`.
                    let e = mids.iter().position(|m| m.is_some())?;
                    let a = tri[(e + 2) % 3];
                    let b = tri[e];
                    let c = tri[(e + 1) % 3];
                    let m = mids[e]?;
                    emit([a, b, m], label, part, sign_of(val[b as usize]));
                    emit([a, m, c], label, part, sign_of(val[c as usize]));
                }
                2 => {
                    // Rotate so the unsplit edge is `(b, c)` and `a` is the lone opposite vertex.
                    let unsplit = mids.iter().position(|m| m.is_none())?;
                    let a = tri[(unsplit + 2) % 3];
                    let b = tri[unsplit];
                    let c = tri[(unsplit + 1) % 3];
                    let m_ab = mids[(unsplit + 2) % 3]?;
                    let m_ca = mids[(unsplit + 1) % 3]?;
                    let sa = sign_of(val[a as usize]);
                    let sbc = sign_of(val[b as usize] + val[c as usize]);
                    emit([a, m_ab, m_ca], label, part, sa);
                    // Choose the shorter diagonal of quad `(m_ab, b, c, m_ca)` to avoid slivers.
                    let d1 = dist2(self.points[m_ab as usize], self.points[c as usize]);
                    let d2 = dist2(self.points[b as usize], self.points[m_ca as usize]);
                    if d1 <= d2 {
                        emit([m_ab, b, c], label, part, sbc);
                        emit([m_ab, c, m_ca], label, part, sbc);
                    } else {
                        emit([m_ab, b, m_ca], label, part, sbc);
                        emit([b, c, m_ca], label, part, sbc);
                    }
                }
                _ => return None,
            }
        }

        self.faces = new_faces;
        self.labels = new_labels;
        self.parts = new_parts;
        Some(new_sides)
    }

    /// Smooth and slice semantic transitions on the high-resolution source mesh so
    /// material borders follow C1 contours instead of raw triangle stair-steps.
    pub(crate) fn slice_semantic_borders(&mut self, passes: usize) -> usize {
        if passes == 0 || self.faces.is_empty() {
            return self.faces.len();
        }
        // Priority order: badges, lamps, glass, chrome, trim (each sliced cleanly against neighbors).
        const ORDER: [u8; 5] = [6, 4, 1, 3, 2];
        let mut locked_mask: u8 = 0;

        for &target in &ORDER {
            let v_count = self.points.len();
            let paired = self.paired_edges();
            let (face_normals, face_areas) = self.face_normals_and_areas();

            // Find vertices on the boundary of `target` (excluding already-finalized higher-priority borders).
            let mut dist_hops = vec![u8::MAX; v_count];
            let mut queue = VecDeque::new();
            let mut crease_vert = vec![false; v_count];
            let mut v_neighbors = vec![Vec::<u32>::new(); v_count];

            const CREASE_COS: f32 = 0.882_947_6; // cos(28 deg)
            for &((u, v), [f, g]) in &paired {
                v_neighbors[u as usize].push(v);
                v_neighbors[v as usize].push(u);
                if v_dot(face_normals[f as usize], face_normals[g as usize]) < CREASE_COS {
                    crease_vert[u as usize] = true;
                    crease_vert[v as usize] = true;
                }
                let lf = self.labels[f as usize];
                let lg = self.labels[g as usize];
                if (lf == target) != (lg == target) {
                    let other = if lf == target { lg } else { lf };
                    if (locked_mask & (1 << other)) == 0 {
                        for idx in [u as usize, v as usize] {
                            if dist_hops[idx] == u8::MAX {
                                dist_hops[idx] = 0;
                                queue.push_back(idx as u32);
                            }
                        }
                    }
                }
            }
            if queue.is_empty() {
                locked_mask |= 1 << target;
                continue;
            }

            // Expand narrow smoothing band 4 hops around the semantic contour.
            const BAND_HOPS: u8 = 4;
            while let Some(u) = queue.pop_front() {
                let d = dist_hops[u as usize];
                if d >= BAND_HOPS {
                    continue;
                }
                for &v in &v_neighbors[u as usize] {
                    if dist_hops[v as usize] == u8::MAX {
                        dist_hops[v as usize] = d + 1;
                        queue.push_back(v);
                    }
                }
            }

            // Initialize continuous area-weighted indicator `phi in [-1, 1]` and dominant fallback label.
            let mut pos_area = vec![0.0f32; v_count];
            let mut neg_area = vec![0.0f32; v_count];
            let mut fallback_area = vec![[0.0f32; 7]; v_count];
            let mut locked_vert = vec![false; v_count];
            for (f, &[a, b, c]) in self.faces.iter().enumerate() {
                let l = self.labels[f];
                let area = face_areas[f];
                for id in [a as usize, b as usize, c as usize] {
                    if (locked_mask & (1 << l)) != 0 {
                        locked_vert[id] = true;
                    }
                    if l == target {
                        pos_area[id] += area;
                    } else {
                        neg_area[id] += area;
                        fallback_area[id][usize::from(l)] += area;
                    }
                }
            }

            let mut phi = vec![-1.0f32; v_count];
            for v in 0..v_count {
                let total = pos_area[v] + neg_area[v];
                if total > 0.0 {
                    phi[v] = (pos_area[v] - neg_area[v]) / total;
                }
            }

            // Taubin smoothing of `phi` inside the narrow band only (zero shrinkage).
            let active: Vec<usize> = (0..v_count)
                .filter(|&v| dist_hops[v] < BAND_HOPS && !locked_vert[v])
                .collect();
            let mut next_phi = phi.clone();
            let taubin_steps = passes.min(12);
            for _ in 0..taubin_steps {
                for &step in &[0.48f32, -0.50f32] {
                    for &v in &active {
                        let nbrs = &v_neighbors[v];
                        if nbrs.is_empty() {
                            continue;
                        }
                        let pv = self.points[v];
                        let mut wsum = 0.0f32;
                        let mut avg = 0.0f32;
                        for &u in nbrs {
                            let d = dist2(pv, self.points[u as usize]).sqrt().max(0.05);
                            let w = 1.0 / d;
                            wsum += w;
                            avg += w * phi[u as usize];
                        }
                        if wsum > 0.0 {
                            let scale = if crease_vert[v] { 0.35 } else { 1.0 };
                            let lap = avg / wsum - phi[v];
                            next_phi[v] = (phi[v] + step * scale * lap).clamp(-1.0, 1.0);
                        }
                    }
                    for &v in &active {
                        phi[v] = next_phi[v];
                    }
                }
            }

            // Mark which original faces are eligible for relabeling (within 2 hops of the border).
            let orig_band: Vec<bool> = self
                .faces
                .iter()
                .enumerate()
                .map(|(f, &[a, b, c])| {
                    let l = self.labels[f];
                    (locked_mask & (1 << l)) == 0
                        && [a, b, c].iter().any(|&v| dist_hops[v as usize] <= 2)
                })
                .collect();

            // Track dominant non-target neighbor label per original vertex for faces moving from `target` -> outside.
            let vert_fallback: Vec<u8> = fallback_area
                .iter()
                .map(|row| {
                    let mut best_l = 0u8;
                    let mut best_a = -1.0f32;
                    for (l, &a) in row.iter().enumerate() {
                        if l as u8 != target && (locked_mask & (1 << l)) == 0 && a > best_a {
                            best_a = a;
                            best_l = l as u8;
                        }
                    }
                    best_l
                })
                .collect();

            // Slice along `phi == 0`! Only relabel faces originating in the border band.
            // To preserve `orig_band` across splits, tag `self.parts` temporarily? No — keep `parts` intact!
            // Instead track band membership using vertex `dist_hops` (new vertices are created on band edges).
            let orig_v_count = v_count;
            let Some(sides) = self.slice_scalar_field(&phi, SNAP_TOL_DEFAULT) else {
                locked_mask |= 1 << target;
                continue;
            };
            let _ = orig_band; // vertex-hop check below handles both unsplit & newly split faces cleanly
            for (f, (&tri, &side)) in self.faces.iter().zip(&sides).enumerate() {
                let l = self.labels[f];
                if (locked_mask & (1 << l)) != 0 {
                    continue;
                }
                let in_band = tri.iter().any(|&v| {
                    let idx = v as usize;
                    idx >= orig_v_count || dist_hops[idx] <= 2
                });
                if !in_band {
                    continue;
                }
                if side > 0 && l != target {
                    self.labels[f] = target;
                } else if side < 0 && l == target {
                    // Pick the dominant non-target label among original corners (fallback 0 = BODY_PAINT).
                    let mut chosen = 0u8;
                    for &v in &tri {
                        let idx = v as usize;
                        if idx < orig_v_count {
                            let fb = vert_fallback[idx];
                            if fb != target {
                                chosen = fb;
                                if fb == 0 {
                                    break;
                                }
                            }
                        }
                    }
                    self.labels[f] = chosen;
                }
            }
            locked_mask |= 1 << target;
        }
        // Clean up any tiny < 6-triangle scraps stranded at triple junctions.
        self.despeckle(6);
        self.faces.len()
    }

    /// Execute declarative 2D polygon / 3D slab cuts packed into `data`:
    /// Each cut record header (14 floats):
    /// `[plane, x0, x1, y0, y1, z0, z1, label_mask, target_type, target_val, mirror_z, mirror_val, flags, n_pts]`
    /// followed by `n_pts * 2` floats `(u, v)`.
    /// - `plane`: `0 = XY`, `1 = XZ`, `2 = ZY`
    /// - `target_type`: `0 = partId`, `1 = semantic label`
    /// - `flags`: bit 0 = invert polygon (select outside), bit 1 = assign without slicing (fast region tag)
    pub(crate) fn slice_cuts(&mut self, data: &[f32], cut_count: usize, recess_depth: f32) -> Option<usize> {
        let mut cursor = 0usize;
        for _ in 0..cut_count {
            let hdr = data.get(cursor..cursor + 14)?;
            cursor += 14;
            if hdr.iter().any(|v| !v.is_finite()) {
                return None;
            }
            let plane = hdr[0].round() as i32;
            let bounds = [hdr[1], hdr[2], hdr[3], hdr[4], hdr[5], hdr[6]];
            let label_mask = hdr[7].round() as u32;
            let target_type = hdr[8].round() as i32;
            let target_val = hdr[9].round() as i32;
            let mirror_z = hdr[10];
            let mirror_val = hdr[11].round() as i32;
            let flags = hdr[12].round() as u32;
            let n_pts = hdr[13].round() as usize;
            if !(0..=2).contains(&plane) || n_pts < 3 || cursor + n_pts * 2 > data.len() {
                return None;
            }
            if target_type == 0 && !(0..=i32::from(MAX_PART_ID)).contains(&target_val) {
                return None;
            }
            if target_type == 1 && (!(0..=6).contains(&target_val) || target_val == 5) {
                return None;
            }
            let mut poly = Vec::with_capacity(n_pts);
            for k in 0..n_pts {
                let u = data[cursor + k * 2];
                let v = data[cursor + k * 2 + 1];
                if !u.is_finite() || !v.is_finite() {
                    return None;
                }
                poly.push([u, v]);
            }
            cursor += n_pts * 2;

            let invert = (flags & 1) != 0;
            let no_slice = (flags & 2) != 0;
            self.apply_single_cut(
                plane,
                bounds,
                &poly,
                label_mask,
                target_type,
                target_val as u8,
                invert,
                no_slice,
            )?;

            if mirror_z > 0.0 {
                if target_type == 0 && !(0..=i32::from(MAX_PART_ID)).contains(&mirror_val) {
                    return None;
                }
                if target_type == 1 && (!(0..=6).contains(&mirror_val) || mirror_val == 5) {
                    return None;
                }
                let m_bounds = [
                    bounds[0],
                    bounds[1],
                    bounds[2],
                    bounds[3],
                    2.0 * mirror_z - bounds[5],
                    2.0 * mirror_z - bounds[4],
                ];
                let m_poly: Vec<[f32; 2]> = match plane {
                    // XY: same polygon, mirrored Z slab
                    0 => poly.clone(),
                    // XZ: mirror v (= z) across mirror_z
                    1 => poly.iter().map(|&[u, v]| [u, 2.0 * mirror_z - v]).collect(),
                    // ZY: mirror u (= z) across mirror_z
                    _ => poly.iter().map(|&[u, v]| [2.0 * mirror_z - u, v]).collect(),
                };
                self.apply_single_cut(
                    plane,
                    m_bounds,
                    &m_poly,
                    label_mask,
                    target_type,
                    mirror_val as u8,
                    invert,
                    no_slice,
                )?;
            }
        }
        if recess_depth > 0.0 && recess_depth.is_finite() {
            self.apply_panel_recess(recess_depth.min(0.20));
        }
        Some(self.faces.len())
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_single_cut(
        &mut self,
        plane: i32,
        bounds: [f32; 6],
        poly: &[[f32; 2]],
        label_mask: u32,
        target_type: i32,
        target_val: u8,
        invert: bool,
        no_slice: bool,
    ) -> Option<()> {
        let eval_phi = |p: Point| -> f32 {
            let [u, v] = match plane {
                0 => [p[0], p[1]],
                1 => [p[0], p[2]],
                _ => [p[2], p[1]],
            };
            let mut d_poly = signed_dist_poly([u, v], poly);
            if invert {
                d_poly = -d_poly;
            }
            let d_box = (bounds[0] - p[0])
                .max(p[0] - bounds[1])
                .max(bounds[2] - p[1])
                .max(p[1] - bounds[3])
                .max(bounds[4] - p[2])
                .max(p[2] - bounds[5]);
            d_poly.max(d_box)
        };

        if no_slice {
            for (f, &[a, b, c]) in self.faces.iter().enumerate() {
                if (label_mask & (1u32 << self.labels[f])) == 0 {
                    continue;
                }
                let pa = self.points[a as usize];
                let pb = self.points[b as usize];
                let pc = self.points[c as usize];
                let center = [
                    (pa[0] + pb[0] + pc[0]) / 3.0,
                    (pa[1] + pb[1] + pc[1]) / 3.0,
                    (pa[2] + pb[2] + pc[2]) / 3.0,
                ];
                if eval_phi(center) <= 0.0 {
                    if target_type == 0 {
                        self.parts[f] = target_val;
                    } else {
                        self.labels[f] = target_val;
                    }
                }
            }
            return Some(());
        }

        let phi: Vec<f32> = self.points.iter().copied().map(eval_phi).collect();
        let sides = self.slice_scalar_field(&phi, SNAP_TOL_DEFAULT)?;
        for (f, &side) in sides.iter().enumerate() {
            if side < 0 && (label_mask & (1u32 << self.labels[f])) != 0 {
                if target_type == 0 {
                    self.parts[f] = target_val;
                } else {
                    self.labels[f] = target_val;
                }
            }
        }
        Some(())
    }

    /// Apply a subtle physical panel gap recess (`depth` in fine cells, e.g. `0.09` = 2.25 mm)
    /// inward along vertex normals on paint-to-paint `partId` boundaries only.
    pub(crate) fn apply_panel_recess(&mut self, depth: f32) {
        if !(depth > 0.0 && depth.is_finite()) || self.faces.is_empty() {
            return;
        }
        let v_count = self.points.len();
        let mut paint_parts = vec![0u32; v_count];
        let mut non_paint = vec![false; v_count];
        let mut v_normals = vec![[0.0f32; 3]; v_count];
        let mut v_faces = vec![Vec::<usize>::new(); v_count];
        let mut orig_cross = Vec::with_capacity(self.faces.len());

        for (f, &[a, b, c]) in self.faces.iter().enumerate() {
            let pa = self.points[a as usize];
            let pb = self.points[b as usize];
            let pc = self.points[c as usize];
            let cr = v_cross(v_sub(pb, pa), v_sub(pc, pa));
            orig_cross.push(cr);
            let l = self.labels[f];
            let part = self.parts[f];
            for id in [a as usize, b as usize, c as usize] {
                v_faces[id].push(f);
                for axis in 0..3 {
                    v_normals[id][axis] += cr[axis];
                }
                if l == 0 {
                    paint_parts[id] |= 1u32 << part;
                } else {
                    non_paint[id] = true;
                }
            }
        }

        let mut next = self.points.clone();
        let mut used_keys: std::collections::HashSet<[i32; 3]> = self
            .points
            .iter()
            .filter_map(|&p| weld_key(p))
            .collect();
        for v in 0..v_count {
            if non_paint[v] || paint_parts[v].count_ones() < 2 {
                continue;
            }
            let Some(n) = unit(v_normals[v]) else {
                continue;
            };
            let p = self.points[v];
            let old_key = weld_key(p);
            for frac in [1.0f32, 0.5, 0.25] {
                let d = depth * frac;
                let cand = [p[0] - n[0] * d, p[1] - n[1] * d, p[2] - n[2] * d];
                let Some(ck) = weld_key(cand) else {
                    continue;
                };
                if Some(ck) != old_key && used_keys.contains(&ck) {
                    continue;
                }
                let valid = v_faces[v].iter().all(|&f| {
                    let [a, b, c] = self.faces[f].map(|i| {
                        if i as usize == v {
                            cand
                        } else {
                            self.points[i as usize]
                        }
                    });
                    let cr = v_cross(v_sub(b, a), v_sub(c, a));
                    let was = orig_cross[f];
                    v_dot(cr, was) > 0.12 * v_dot(was, was)
                });
                if valid {
                    if let Some(ok) = old_key {
                        used_keys.remove(&ok);
                    }
                    used_keys.insert(ck);
                    next[v] = cand;
                    break;
                }
            }
        }
        self.points = next;
    }

    /// Feature-preserving bilateral normal-guided vertex fairing (Zheng et al. 2011).
    /// Strictly preserves creases `> crease_deg`, locks semantic/panel boundaries,
    /// and clamps cumulative vertex displacement to `<= min(max_disp, 0.45)` fine cells.
    pub(crate) fn bilateral_fair(
        &mut self,
        normal_iters: usize,
        vertex_iters: usize,
        crease_deg: f32,
        max_disp: f32,
    ) -> usize {
        if normal_iters == 0 || vertex_iters == 0 || self.faces.is_empty() {
            return self.points.len();
        }
        let max_disp = max_disp.clamp(0.0, HARD_MAX_FAIR_DISP);
        if max_disp <= 0.0 {
            return self.points.len();
        }
        let cos_crease = crease_deg.clamp(5.0, 60.0).to_radians().cos();
        let v_count = self.points.len();
        let f_count = self.faces.len();
        let orig_points = self.points.clone();
        let paired = self.paired_edges();
        let (mut normals, areas) = self.face_normals_and_areas();
        let mut orig_cross = Vec::with_capacity(f_count);
        let mut v_faces = vec![Vec::<usize>::new(); v_count];
        let mut v_labels = vec![0u16; v_count];
        let mut v_parts = vec![0u32; v_count];

        for (f, &[a, b, c]) in self.faces.iter().enumerate() {
            let pa = orig_points[a as usize];
            let pb = orig_points[b as usize];
            let pc = orig_points[c as usize];
            orig_cross.push(v_cross(v_sub(pb, pa), v_sub(pc, pa)));
            let l = self.labels[f];
            let part = self.parts[f];
            for id in [a as usize, b as usize, c as usize] {
                v_faces[id].push(f);
                v_labels[id] |= 1u16 << l;
                v_parts[id] |= 1u32 << part;
            }
        }

        // Lock vertices on semantic/panel boundaries, sharp creases (> crease_deg),
        // or high-detail material labels (CHROME=3, BADGE_PLATE=6). Interior LAMP (4)
        // vertices fair like paint so lenses read as smooth sculpted glass; their
        // borders stay locked because they touch a second label.
        let mut locked = vec![false; v_count];
        for v in 0..v_count {
            if v_labels[v].count_ones() != 1
                || v_parts[v].count_ones() != 1
                || (v_labels[v] & ((1 << 3) | (1 << 6))) != 0
            {
                locked[v] = true;
            }
        }

        let mut face_adj = vec![Vec::<usize>::new(); f_count];
        let mut v_neighbors = vec![Vec::<u32>::new(); v_count];
        for &((u, v), [f, g]) in &paired {
            v_neighbors[u as usize].push(v);
            v_neighbors[v as usize].push(u);
            let fi = f as usize;
            let gi = g as usize;
            let cos_ang = v_dot(normals[fi], normals[gi]);
            if cos_ang < cos_crease {
                locked[u as usize] = true;
                locked[v as usize] = true;
            } else if self.labels[fi] == self.labels[gi] && self.parts[fi] == self.parts[gi] {
                face_adj[fi].push(gi);
                face_adj[gi].push(fi);
            }
        }

        // Step 1: Bilateral face normal filtering.
        let centroids: Vec<Point> = self
            .faces
            .iter()
            .map(|&[a, b, c]| {
                let pa = orig_points[a as usize];
                let pb = orig_points[b as usize];
                let pc = orig_points[c as usize];
                [
                    (pa[0] + pb[0] + pc[0]) / 3.0,
                    (pa[1] + pb[1] + pc[1]) / 3.0,
                    (pa[2] + pb[2] + pc[2]) / 3.0,
                ]
            })
            .collect();
        let two_sigma_s2 = 2.0 * 3.0 * 3.0;
        let two_sigma_r2 = 2.0 * 0.05 * 0.05;
        let mut next_normals = normals.clone();

        for _ in 0..normal_iters.min(16) {
            for f in 0..f_count {
                if face_adj[f].is_empty() {
                    next_normals[f] = normals[f];
                    continue;
                }
                let nf = normals[f];
                let cf = centroids[f];
                let mut sum = nf.map(|x| x * areas[f]);
                for &g in &face_adj[f] {
                    let ng = normals[g];
                    let cos_ang = v_dot(nf, ng);
                    if cos_ang < cos_crease {
                        continue;
                    }
                    let d2 = dist2(cf, centroids[g]);
                    let dn = 1.0 - cos_ang;
                    let w = areas[g]
                        * fast_gauss(d2, two_sigma_s2)
                        * fast_gauss(dn * dn, two_sigma_r2);
                    for axis in 0..3 {
                        sum[axis] += ng[axis] * w;
                    }
                }
                next_normals[f] = unit(sum).unwrap_or(nf);
            }
            normals.copy_from_slice(&next_normals);
        }

        // Step 2: Normal-guided vertex position update with hard displacement clamp.
        let max_disp_sq = max_disp * max_disp;
        let mut next_points = self.points.clone();
        let mut used_keys: std::collections::HashSet<[i32; 3]> = self
            .points
            .iter()
            .filter_map(|&p| weld_key(p))
            .collect();
        let mut cur_centroids = centroids;
        for _ in 0..vertex_iters.min(16) {
            for (f, &[a, b, c]) in self.faces.iter().enumerate() {
                let pa = self.points[a as usize];
                let pb = self.points[b as usize];
                let pc = self.points[c as usize];
                cur_centroids[f] = [
                    (pa[0] + pb[0] + pc[0]) / 3.0,
                    (pa[1] + pb[1] + pc[1]) / 3.0,
                    (pa[2] + pb[2] + pc[2]) / 3.0,
                ];
            }
            for v in 0..v_count {
                if locked[v] || v_faces[v].is_empty() {
                    continue;
                }
                let p = self.points[v];
                let old_key = weld_key(p);
                let mut disp = [0.0f32; 3];
                let mut n_avg = [0.0f32; 3];
                let mut area_sum = 0.0f32;
                for &f in &v_faces[v] {
                    let a = areas[f];
                    let nf = normals[f];
                    let proj = v_dot(nf, v_sub(cur_centroids[f], p));
                    for axis in 0..3 {
                        disp[axis] += a * proj * nf[axis];
                        n_avg[axis] += a * nf[axis];
                    }
                    area_sum += a;
                }
                if area_sum <= 0.0 {
                    continue;
                }
                let inv = 0.65 / area_sum;
                let mut step = disp.map(|x| x * inv);

                // Subtle tangential regularization to prevent triangle skew.
                if let (Some(nv), false) = (unit(n_avg), v_neighbors[v].is_empty()) {
                    let mut lap = [0.0f32; 3];
                    let inv_k = 1.0 / v_neighbors[v].len() as f32;
                    for &u in &v_neighbors[v] {
                        let d = v_sub(self.points[u as usize], p);
                        for axis in 0..3 {
                            lap[axis] += d[axis] * inv_k;
                        }
                    }
                    let along = v_dot(lap, nv);
                    for axis in 0..3 {
                        step[axis] += 0.06 * (lap[axis] - nv[axis] * along);
                    }
                }

                let mut cand = [p[0] + step[0], p[1] + step[1], p[2] + step[2]];
                let total = v_sub(cand, orig_points[v]);
                let total_sq = v_dot(total, total);
                if total_sq > max_disp_sq {
                    let scale = max_disp / total_sq.sqrt();
                    cand = [
                        orig_points[v][0] + total[0] * scale,
                        orig_points[v][1] + total[1] * scale,
                        orig_points[v][2] + total[2] * scale,
                    ];
                }
                let Some(ck) = weld_key(cand) else {
                    continue;
                };
                if Some(ck) != old_key && used_keys.contains(&ck) {
                    continue;
                }
                let valid = v_faces[v].iter().all(|&f| {
                    let [a, b, c] = self.faces[f].map(|i| {
                        if i as usize == v {
                            cand
                        } else {
                            self.points[i as usize]
                        }
                    });
                    let cr = v_cross(v_sub(b, a), v_sub(c, a));
                    let was = orig_cross[f];
                    v_dot(cr, was) > 0.12 * v_dot(was, was)
                });
                if valid {
                    if let Some(ok) = old_key {
                        used_keys.remove(&ok);
                    }
                    used_keys.insert(ck);
                    next_points[v] = cand;
                }
            }
            self.points.copy_from_slice(&next_points);
        }
        v_count
    }
}

/// Exact signed Euclidean distance in 2D to a closed polygon: `< 0` inside, `> 0` outside.
fn signed_dist_poly(p: [f32; 2], poly: &[[f32; 2]]) -> f32 {
    let n = poly.len();
    let mut min_d2 = f32::INFINITY;
    let mut inside = false;
    let mut j = n - 1;
    for i in 0..n {
        let a = poly[j];
        let b = poly[i];
        let ab = [b[0] - a[0], b[1] - a[1]];
        let ap = [p[0] - a[0], p[1] - a[1]];
        let ab2 = ab[0] * ab[0] + ab[1] * ab[1];
        let t = if ab2 > 1e-12 {
            ((ap[0] * ab[0] + ap[1] * ab[1]) / ab2).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let dx = ap[0] - t * ab[0];
        let dy = ap[1] - t * ab[1];
        let d2 = dx * dx + dy * dy;
        if d2 < min_d2 {
            min_d2 = d2;
        }
        let cond_y = (a[1] > p[1]) != (b[1] > p[1]);
        if cond_y {
            let x_int = a[0] + (p[1] - a[1]) * (b[0] - a[0]) / (b[1] - a[1]);
            if p[0] < x_int {
                inside = !inside;
            }
        }
        j = i;
    }
    let d = min_d2.sqrt();
    if inside { -d } else { d }
}

/// Exterior faces bucketed on a coarse grid, for "does this short inward segment cross the shell" tests.
struct ShellSegments<'a> {
    points: &'a [Point],
    faces: &'a [[u32; 3]],
    cell: f32,
    cells: HashMap<[i32; 3], Vec<u32>>,
}

impl<'a> ShellSegments<'a> {
    fn new(points: &'a [Point], faces: &'a [[u32; 3]], reach: f32) -> Self {
        let cell = reach.max(0.5) * 2.0;
        let mut cells = HashMap::<[i32; 3], Vec<u32>>::new();
        for (fi, f) in faces.iter().enumerate() {
            let [a, b, c] = f.map(|i| points[i as usize]);
            let lo: [i32; 3] = std::array::from_fn(|k| (a[k].min(b[k]).min(c[k]) / cell).floor() as i32);
            let hi: [i32; 3] = std::array::from_fn(|k| (a[k].max(b[k]).max(c[k]) / cell).floor() as i32);
            for x in lo[0]..=hi[0] {
                for y in lo[1]..=hi[1] {
                    for z in lo[2]..=hi[2] {
                        cells.entry([x, y, z]).or_default().push(fi as u32);
                    }
                }
            }
        }
        Self { points, faces, cell, cells }
    }

    /// Smallest `t` in `(0, len]` where `p + t * dir` (unit `dir`) crosses a face not incident to `v`.
    fn first_hit(&self, v: u32, p: Point, dir: Point, len: f32) -> Option<f32> {
        let q = [p[0] + dir[0] * len, p[1] + dir[1] * len, p[2] + dir[2] * len];
        let lo: [i32; 3] = std::array::from_fn(|k| (p[k].min(q[k]) / self.cell).floor() as i32);
        let hi: [i32; 3] = std::array::from_fn(|k| (p[k].max(q[k]) / self.cell).floor() as i32);
        let mut best: Option<f32> = None;
        for x in lo[0]..=hi[0] {
            for y in lo[1]..=hi[1] {
                for z in lo[2]..=hi[2] {
                    for &fi in self.cells.get(&[x, y, z]).map_or(&[][..], Vec::as_slice) {
                        let f = self.faces[fi as usize];
                        if f.contains(&v) {
                            continue;
                        }
                        let [a, b, c] = f.map(|i| self.points[i as usize]);
                        if let Some(t) = segment_triangle(p, dir, len, a, b, c)
                            && best.is_none_or(|b| t < b)
                        {
                            best = Some(t);
                        }
                    }
                }
            }
        }
        best
    }
}

/// Moller-Trumbore: the ray parameter in `(1e-5, len]` where `p + t * dir` meets triangle `abc`.
fn segment_triangle(p: Point, dir: Point, len: f32, a: Point, b: Point, c: Point) -> Option<f32> {
    let e1 = v_sub(b, a);
    let e2 = v_sub(c, a);
    let h = v_cross(dir, e2);
    let det = v_dot(e1, h);
    if det.abs() < 1e-12 {
        return None;
    }
    let inv = 1.0 / det;
    let s = v_sub(p, a);
    let u = v_dot(s, h) * inv;
    if !(0.0..=1.0).contains(&u) {
        return None;
    }
    let q = v_cross(s, e1);
    let w = v_dot(dir, q) * inv;
    if w < 0.0 || u + w > 1.0 {
        return None;
    }
    let t = v_dot(e2, q) * inv;
    (t > 1e-5 && t <= len).then_some(t)
}

/// Bake-time panel rim flanges (#584): an inward return wall along every
/// opening/breakaway panel border, emitted as a separate double-sided mesh so
/// the reduced exterior's manifold topology, euler and silhouette are untouched.
#[derive(Default)]
pub(crate) struct PanelRims {
    pub points: Vec<Point>,
    pub normals: Vec<Point>,
    pub faces: Vec<[u32; 3]>,
    pub parts: Vec<u8>,
}

/// Returns `None` for invalid input (bad lengths, out-of-range indices or
/// parts, non-finite or inverted depths); `Some` with no faces means the mask
/// selected no panel border. Output order follows face order, so the packed
/// bytes are deterministic (the map below is only used for lookups).
pub(crate) fn panel_rims(
    positions: &[f32],
    indices: &[u32],
    parts: &[u8],
    depth: f32,
    inset: f32,
    part_mask: u32,
) -> Option<PanelRims> {
    let (points, rem_p) = positions.as_chunks::<3>();
    let (faces, rem_i) = indices.as_chunks::<3>();
    if !rem_p.is_empty()
        || !rem_i.is_empty()
        || parts.len() != faces.len()
        || !(inset.is_finite() && depth.is_finite() && inset >= 0.0 && depth > inset)
        || parts.iter().any(|&p| p > MAX_PART_ID)
        || faces.iter().flatten().any(|&i| i as usize >= points.len())
        || points.iter().flatten().any(|c| !c.is_finite())
    {
        return None;
    }
    let mut out = PanelRims::default();
    if part_mask == 0 || faces.is_empty() {
        return Some(out);
    }
    let selected = |part: u8| (part_mask >> part) & 1 != 0;
    let face_normal = |f: &[u32; 3]| {
        let [a, b, c] = f.map(|i| points[i as usize]);
        v_cross(v_sub(b, a), v_sub(c, a))
    };
    // Directed half-edge -> owning face.
    let mut half = HashMap::<(u32, u32), u32>::with_capacity(faces.len() * 3);
    for (fi, f) in faces.iter().enumerate() {
        for k in 0..3 {
            half.entry((f[k], f[(k + 1) % 3])).or_insert(fi as u32);
        }
    }
    // Area-weighted per-(vertex, part) normals and the border edges, both in face order.
    let mut ring = HashMap::<(u32, u8), u32>::new();
    let mut ring_normal: Vec<Point> = Vec::new();
    let mut ring_edge: Vec<Point> = Vec::new();
    let mut borders: Vec<(u32, u32, u8, Point)> = Vec::new();
    for (fi, f) in faces.iter().enumerate() {
        let part = parts[fi];
        if !selected(part) {
            continue;
        }
        let n = face_normal(f);
        let Some(nf) = unit(n) else { continue };
        for k in 0..3 {
            let (a, b) = (f[k], f[(k + 1) % 3]);
            let border = match half.get(&(b, a)) {
                Some(&other) => parts[other as usize] != part,
                None => true,
            };
            if !border {
                continue;
            }
            let e = v_sub(points[b as usize], points[a as usize]);
            if v_dot(e, e) < 1e-8 {
                continue;
            }
            let Some(outward) = unit(v_cross(e, nf)) else { continue };
            borders.push((a, b, part, outward));
        }
    }
    if borders.is_empty() {
        return Some(out);
    }
    // Ring slots per selected (vertex, part). The flange pushes along the vertex's combined shell
    // normal over every incident face of every part: a part-only average at a recessed cavity lip
    // (the kidney opening's downward top wall) tilts up and drove the flange through the hood nose.
    let mut shell_normal = vec![[0.0f32; 3]; points.len()];
    for (fi, f) in faces.iter().enumerate() {
        let n = face_normal(f);
        for &v in f {
            let acc = &mut shell_normal[v as usize];
            *acc = [acc[0] + n[0], acc[1] + n[1], acc[2] + n[2]];
        }
        let part = parts[fi];
        if !selected(part) {
            continue;
        }
        for &v in f {
            let next = ring_normal.len() as u32;
            let s = *ring.entry((v, part)).or_insert(next) as usize;
            if s == ring_normal.len() {
                ring_normal.push([0.0; 3]);
                ring_edge.push([0.0; 3]);
            }
            let acc = &mut ring_normal[s];
            *acc = [acc[0] + n[0], acc[1] + n[1], acc[2] + n[2]];
        }
    }
    let shell = ShellSegments::new(points, faces, depth);
    for &(a, b, part, outward) in &borders {
        for v in [a, b] {
            if let Some(&s) = ring.get(&(v, part)) {
                let acc = &mut ring_edge[s as usize];
                *acc = [acc[0] + outward[0], acc[1] + outward[1], acc[2] + outward[2]];
            }
        }
    }
    // Two ring vertices (lip start, flange back) per border (vertex, part), created on first use.
    let mut emitted = vec![u32::MAX; ring_normal.len()];
    let mut refused = vec![false; ring_normal.len()];
    let mut ring_vertex = |v: u32, part: u8, out: &mut PanelRims| -> Option<u32> {
        let s = *ring.get(&(v, part))? as usize;
        if emitted[s] != u32::MAX {
            return Some(emitted[s]);
        }
        if refused[s] {
            return None;
        }
        refused[s] = true;
        let n = unit(shell_normal[v as usize]).or_else(|| unit(ring_normal[s]))?;
        let side = unit(ring_edge[s]).unwrap_or(n);
        let p = points[v as usize];
        // Stop short of any other sheet of the shell the flange would cross (a hood nose a few
        // millimetres above a cavity lip); a flange with no room past its inset is not built.
        let reach = shell.first_hit(v, p, [-n[0], -n[1], -n[2]], depth).map_or(depth, |t| t * 0.5);
        if reach <= inset {
            return None;
        }
        let base = out.points.len() as u32;
        out.points.push([p[0] - n[0] * inset, p[1] - n[1] * inset, p[2] - n[2] * inset]);
        out.points.push([p[0] - n[0] * reach, p[1] - n[1] * reach, p[2] - n[2] * reach]);
        out.normals.push(side);
        out.normals.push(side);
        emitted[s] = base;
        Some(base)
    };
    for &(a, b, part, outward) in &borders {
        let (Some(ra), Some(rb)) = (ring_vertex(a, part, &mut out), ring_vertex(b, part, &mut out)) else {
            continue;
        };
        let (a_start, a_back, b_start, b_back) = (ra, ra + 1, rb, rb + 1);
        for tri in [[a_start, b_start, b_back], [a_start, b_back, a_back]] {
            let [p0, p1, p2] = tri.map(|i| out.points[i as usize]);
            let n = v_cross(v_sub(p1, p0), v_sub(p2, p0));
            let len2 = v_dot(n, n);
            if !(len2 > 1e-12 && len2.is_finite()) {
                continue;
            }
            // Wind each triangle so its geometric normal faces away from the owning panel.
            out.faces.push(if v_dot(n, outward) >= 0.0 { tri } else { [tri[0], tri[2], tri[1]] });
            out.parts.push(part);
        }
    }
    Some(out)
}

thread_local! {
    static RIMS: std::cell::RefCell<PanelRims> = std::cell::RefCell::new(PanelRims::default());
}

/// Build rim flanges on the staged exterior (`hero_topology_room` positions and
/// indices, `hero_parts_ptr` parts). Leaves the staged exterior untouched.
/// Returns the rim triangle count, or `usize::MAX` when the staged input is invalid.
#[unsafe(no_mangle)]
pub extern "C" fn hero_panel_rims(depth: f32, inset: f32, part_mask: u32) -> usize {
    let built = crate::hero_topology::with_staged(|positions, indices, parts| {
        panel_rims(positions, indices, parts, depth, inset, part_mask)
    });
    RIMS.with_borrow_mut(|r| match built {
        Some(rims) => {
            *r = rims;
            r.faces.len()
        }
        None => {
            *r = PanelRims::default();
            usize::MAX
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_rims_vertices() -> usize {
    RIMS.with_borrow(|r| r.points.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_rims_positions() -> *const Point {
    RIMS.with_borrow(|r| r.points.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_rims_normals() -> *const Point {
    RIMS.with_borrow(|r| r.normals.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_rims_indices() -> *const [u32; 3] {
    RIMS.with_borrow(|r| r.faces.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_rims_parts() -> *const u8 {
    RIMS.with_borrow(|r| r.parts.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Closed subdivided cube on `[0, n] x [0, n] x [0, n]` with exact manifold winding.
    fn closed_grid_box(n: usize) -> PreMesh {
        let mut points = Vec::new();
        let mut vert_map = HashMap::<(usize, usize, usize), u32>::new();
        let mut v_id = |x: usize, y: usize, z: usize, pts: &mut Vec<Point>| -> u32 {
            *vert_map.entry((x, y, z)).or_insert_with(|| {
                let id = pts.len() as u32;
                pts.push([x as f32, y as f32, z as f32]);
                id
            })
        };
        let mut faces = Vec::new();
        let mut emit_quad = |a: u32, b: u32, c: u32, d: u32| {
            faces.push([a, b, c]);
            faces.push([a, c, d]);
        };
        for i in 0..n {
            for j in 0..n {
                // +Z face (z = n)
                let a = v_id(i, j, n, &mut points);
                let b = v_id(i + 1, j, n, &mut points);
                let c = v_id(i + 1, j + 1, n, &mut points);
                let d = v_id(i, j + 1, n, &mut points);
                emit_quad(a, b, c, d);
                // -Z face (z = 0)
                let a = v_id(i, j, 0, &mut points);
                let b = v_id(i, j + 1, 0, &mut points);
                let c = v_id(i + 1, j + 1, 0, &mut points);
                let d = v_id(i + 1, j, 0, &mut points);
                emit_quad(a, b, c, d);
                // +Y face (y = n)
                let a = v_id(i, n, j, &mut points);
                let b = v_id(i, n, j + 1, &mut points);
                let c = v_id(i + 1, n, j + 1, &mut points);
                let d = v_id(i + 1, n, j, &mut points);
                emit_quad(a, b, c, d);
                // -Y face (y = 0)
                let a = v_id(i, 0, j, &mut points);
                let b = v_id(i + 1, 0, j, &mut points);
                let c = v_id(i + 1, 0, j + 1, &mut points);
                let d = v_id(i, 0, j + 1, &mut points);
                emit_quad(a, b, c, d);
                // +X face (x = n)
                let a = v_id(n, i, j, &mut points);
                let b = v_id(n, i + 1, j, &mut points);
                let c = v_id(n, i + 1, j + 1, &mut points);
                let d = v_id(n, i, j + 1, &mut points);
                emit_quad(a, b, c, d);
                // -X face (x = 0)
                let a = v_id(0, i, j, &mut points);
                let b = v_id(0, i, j + 1, &mut points);
                let c = v_id(0, i + 1, j + 1, &mut points);
                let d = v_id(0, i + 1, j, &mut points);
                emit_quad(a, b, c, d);
            }
        }
        let n_faces = faces.len();
        PreMesh {
            points,
            faces,
            labels: vec![0; n_faces],
            parts: vec![0; n_faces],
        }
    }

    fn assert_watertight_manifold(mesh: &PreMesh) {
        let mut edges = HashMap::<(u32, u32), (usize, bool)>::new();
        for (fi, &[a, b, c]) in mesh.faces.iter().enumerate() {
            assert!(a != b && b != c && c != a, "degenerate indices on face {fi}");
            let cr = v_cross(
                v_sub(mesh.points[b as usize], mesh.points[a as usize]),
                v_sub(mesh.points[c as usize], mesh.points[a as usize]),
            );
            let area2 = v_dot(cr, cr);
            assert!(area2 > 1e-10, "sliver/zero-area face {fi}: area2={area2}");
            for (u, v) in [(a, b), (b, c), (c, a)] {
                let key = if u < v { (u, v) } else { (v, u) };
                let fwd = u < v;
                if let Some((other, other_fwd)) = edges.remove(&key) {
                    assert_ne!(
                        fwd, other_fwd,
                        "flipped orientation across edge {key:?} between faces {other} and {fi}"
                    );
                } else {
                    edges.insert(key, (fi, fwd));
                }
            }
        }
        assert!(
            edges.is_empty(),
            "mesh has {} open/T-junction edges",
            edges.len()
        );
    }

    #[test]
    fn despeckle_removes_small_islands_and_keeps_large_regions() {
        let mut mesh = closed_grid_box(6);
        assert_watertight_manifold(&mesh);
        // Paint a 4-triangle speckle island on +Z (label 2) and a 20-triangle patch on -Z (label 1).
        let mut small = 0;
        let mut big = 0;
        for (f, &[a, b, c]) in mesh.faces.iter().enumerate() {
            let cx = (mesh.points[a as usize][0] + mesh.points[b as usize][0] + mesh.points[c as usize][0]) / 3.0;
            let cy = (mesh.points[a as usize][1] + mesh.points[b as usize][1] + mesh.points[c as usize][1]) / 3.0;
            let cz = (mesh.points[a as usize][2] + mesh.points[b as usize][2] + mesh.points[c as usize][2]) / 3.0;
            if cz > 5.9 && cx > 2.0 && cx < 4.0 && cy > 2.0 && cy < 3.0 {
                mesh.labels[f] = 2;
                small += 1;
            }
            if cz < 0.1 && cx > 1.0 && cx < 5.0 && cy > 1.0 && cy < 4.0 {
                mesh.labels[f] = 1;
                big += 1;
            }
        }
        assert!(small > 0 && small < 16);
        assert!(big >= 16);
        let removed = mesh.despeckle(16);
        assert_eq!(removed, small);
        assert_eq!(mesh.labels.iter().filter(|&&l| l == 2).count(), 0);
        assert_eq!(mesh.labels.iter().filter(|&&l| l == 1).count(), big);
    }

    #[test]
    fn slice_mesh_is_watertight_zero_tjunction_and_sliver_free() {
        let mut mesh = closed_grid_box(6);
        let orig_faces = mesh.faces.len();
        // Diagonal tilted cut plane x + 0.7*y - 5.2 = 0 across the box + polygon panel cut.
        let phi: Vec<f32> = mesh
            .points
            .iter()
            .map(|p| p[0] + 0.7 * p[1] - 5.2)
            .collect();
        let sides = mesh.slice_scalar_field(&phi, SNAP_TOL_DEFAULT).expect("slice ok");
        assert_eq!(sides.len(), mesh.faces.len());
        assert!(mesh.faces.len() > orig_faces);
        assert_watertight_manifold(&mesh);

        // Also test declarative polygon cut + subtle recess + mirror.
        let cut_data: Vec<f32> = vec![
            0.0, // XY plane
            0.5, 5.5, 0.5, 5.5, 3.0, 6.5, // bounds
            1.0, // label_mask: BODY_PAINT
            0.0, // target_type: partId
            5.0, // target_val: DOOR_FL
            3.0, // mirror_z = 3.0
            6.0, // mirror_val: DOOR_FR
            0.0, // flags
            4.0, // 4 polygon corners
            1.3, 1.3, 4.7, 1.3, 4.7, 4.7, 1.3, 4.7,
        ];
        mesh.slice_cuts(&cut_data, 1, 0.09).expect("panel cut ok");
        assert_watertight_manifold(&mesh);
        assert!(mesh.parts.iter().any(|&p| p == 5));
        assert!(mesh.parts.iter().any(|&p| p == 6));
        assert!(mesh.parts.iter().any(|&p| p == 0));
    }

    #[test]
    fn bilateral_fair_smooths_waves_keeps_sharp_creases_and_clamps_disp() {
        let mut mesh = closed_grid_box(8);
        let smooth_orig = mesh.points.clone();
        // Add gentle spatial micro-wave ripples on the +Y top face interior (dihedral < 15 deg),
        // while keeping the 90-degree cube corners sharp (> 18 deg).
        for p in &mut mesh.points {
            if p[1] > 7.9 && p[0] > 0.5 && p[0] < 7.5 && p[2] > 0.5 && p[2] < 7.5 {
                let wave = 0.14 * (p[0] * 1.1).sin() * (p[2] * 1.1).sin();
                p[1] += wave;
            }
        }
        let noisy = mesh.points.clone();
        let noisy_err: f32 = noisy
            .iter()
            .zip(&smooth_orig)
            .map(|(a, b)| (a[1] - b[1]).abs())
            .fold(0.0, f32::max);

        mesh.bilateral_fair(6, 8, 18.0, 0.45);
        assert_watertight_manifold(&mesh);

        // Verify hard displacement clamp <= 0.45 from noisy input AND sharp 90-deg edges untouched.
        for (i, (&p, &q)) in mesh.points.iter().zip(&noisy).enumerate() {
            let d = dist2(p, q).sqrt();
            assert!(d <= 0.4501, "vertex {i} moved {d} > 0.45");
            // Cube edge vertices sit on 90-degree creases and must remain locked.
            let on_edge = [0, 1, 2]
                .iter()
                .filter(|&&a| q[a] < 0.01 || q[a] > 7.99)
                .count()
                >= 2;
            if on_edge {
                assert!(d < 1e-6, "sharp crease vertex {i} drifted by {d}");
            }
        }
        let faired_err: f32 = mesh
            .points
            .iter()
            .zip(&smooth_orig)
            .map(|(a, b)| (a[1] - b[1]).abs())
            .fold(0.0, f32::max);
        assert!(
            faired_err < noisy_err * 0.75,
            "bilateral_fair did not smooth micro-waves: noisy={noisy_err} faired={faired_err}"
        );
    }

    #[test]
    fn undertray_clip_lifts_hanging_flap_and_keeps_manifold() {
        let mut mesh = closed_grid_box(6);
        // Pull bottom center vertices down into a hanging flap at y = -2.5.
        for p in &mut mesh.points {
            if p[1] < 0.1 && p[0] > 1.5 && p[0] < 4.5 && p[2] > 1.5 && p[2] < 4.5 {
                p[1] = -2.5;
            }
        }
        let zones = [[1.0, 5.0, 1.0, 5.0, 0.0, 0.5, 0.5, 2.0]];
        let lifted = mesh.clip_undertray(&zones);
        assert!(lifted > 0);
        assert_watertight_manifold(&mesh);
        let min_y = mesh.points.iter().map(|p| p[1]).fold(f32::INFINITY, f32::min);
        assert!(min_y >= -0.05, "hanging flap not lifted: min_y={min_y}");
    }

    fn split_box(n: usize, part: u8) -> (Vec<f32>, Vec<u32>, Vec<u8>) {
        let mesh = closed_grid_box(n);
        let half = n as f32 * 0.5;
        let parts = mesh
            .faces
            .iter()
            .map(|f| {
                let cx = f.iter().map(|&i| mesh.points[i as usize][0]).sum::<f32>() / 3.0;
                if cx < half { part } else { 0 }
            })
            .collect();
        (mesh.points.concat(), mesh.faces.concat(), parts)
    }

    #[test]
    fn panel_rims_follow_part_border_inward_and_face_away_from_the_panel() {
        let n = 4;
        let (positions, indices, parts) = split_box(n, 3);
        let before = (positions.clone(), indices.clone());
        let rims = panel_rims(&positions, &indices, &parts, 0.55, 0.08, 1 << 3).expect("valid input");
        // The x = 2 seam crosses four box faces, four unit edges each: 16 border edges, two triangles each.
        assert_eq!(rims.faces.len(), 32);
        // Ring vertices are shared per (vertex, part): 16 seam vertices, two rings each.
        assert_eq!(rims.points.len(), 32);
        assert!(rims.parts.iter().all(|&p| p == 3));
        assert_eq!((positions, indices), before, "the staged exterior must not change");
        let size = n as f32;
        for p in &rims.points {
            assert!(p.iter().all(|&c| c > 0.0 && c < size), "rim vertex {p:?} is not tucked inside");
        }
        for f in &rims.faces {
            let [a, b, c] = f.map(|i| rims.points[i as usize]);
            let normal = v_cross(v_sub(b, a), v_sub(c, a));
            // The hood occupies x < 2, so its border flange faces +x, toward the neighbouring part.
            assert!(normal[0] > 0.0, "flange winding faces back into the panel: {normal:?}");
        }
        for n in &rims.normals {
            assert!(n[0] > 0.5, "shared edge normal {n:?} should point away from the panel");
        }
    }

    /// A hood (part 3, y = 2) over a front fascia bar (part 1, x = 10) whose kidney cavity top wall
    /// (part 1, y = 1.5, facing down) ends in an open lip at x = 9. Optionally without the hood.
    fn recessed_nose(with_hood: bool) -> (Vec<f32>, Vec<u32>, Vec<u8>) {
        let points: Vec<Point> = vec![
            [10.0, 1.5, 0.0], [10.0, 2.0, 0.0], [10.0, 2.0, 4.0], [10.0, 1.5, 4.0], // fascia bar, +x
            [9.0, 1.5, 0.0], [9.0, 1.5, 4.0],                                     // cavity lip
            [0.0, 2.0, 0.0], [0.0, 2.0, 4.0],                                     // hood back edge
        ];
        let mut faces: Vec<[u32; 3]> = vec![[0, 1, 2], [0, 2, 3], [4, 0, 3], [4, 3, 5]];
        let mut parts = vec![1u8; 4];
        if with_hood {
            faces.extend([[6, 7, 2], [6, 2, 1]]);
            parts.extend([3, 3]);
        }
        (points.concat(), faces.concat(), parts)
    }

    #[test]
    fn panel_rims_at_a_recessed_cavity_lip_never_cross_the_hood_above() {
        let mask = (1 << 1) | (1 << 3);
        // Without the hood the lip's downward wall pushes its flange straight up, past where the hood sits.
        let (positions, indices, parts) = recessed_nose(false);
        let open = panel_rims(&positions, &indices, &parts, 1.0, 0.08, mask).expect("valid input");
        assert!(open.points.iter().any(|p| p[1] > 2.0), "the lip flange should rise past y = 2 with no hood");
        // With the hood the same flange stops short of it, and no rim vertex leaves the nose.
        let (positions, indices, parts) = recessed_nose(true);
        let rims = panel_rims(&positions, &indices, &parts, 1.0, 0.08, mask).expect("valid input");
        assert!(!rims.faces.is_empty());
        for p in &rims.points {
            assert!(p[1] < 2.0 - 1e-4 && p[0] < 10.0 - 1e-4, "rim vertex {p:?} pokes out through the hood or fascia");
        }
        let lip = rims.points.iter().filter(|p| p[0] > 8.9 && p[0] < 9.1 && p[1] > 1.5 + 1e-3).count();
        assert!(lip > 0, "the lip flange should be shortened, not dropped, when it has room past its inset");
    }

    #[test]
    fn panel_rims_empty_mask_or_borderless_part_and_invalid_input() {
        let (positions, indices, parts) = split_box(3, 3);
        assert!(panel_rims(&positions, &indices, &parts, 0.55, 0.08, 0).unwrap().faces.is_empty());
        // Mask selects a part absent from the mesh.
        assert!(panel_rims(&positions, &indices, &parts, 0.55, 0.08, 1 << 5).unwrap().faces.is_empty());
        // A closed single-part mesh has no border at all.
        let whole = vec![3u8; parts.len()];
        assert!(panel_rims(&positions, &indices, &whole, 0.55, 0.08, 1 << 3).unwrap().faces.is_empty());
        // Both sides selected: each part gets its own flange along the shared seam.
        let both = panel_rims(&positions, &indices, &parts, 0.55, 0.08, (1 << 3) | 1).unwrap();
        assert_eq!(both.faces.len(), 2 * panel_rims(&positions, &indices, &parts, 0.55, 0.08, 1 << 3).unwrap().faces.len());
        let mut bad = indices.clone();
        bad[0] = u32::MAX;
        assert!(panel_rims(&positions, &bad, &parts, 0.55, 0.08, 1 << 3).is_none());
        assert!(panel_rims(&positions, &indices, &parts[1..], 0.55, 0.08, 1 << 3).is_none());
        assert!(panel_rims(&positions, &indices, &parts, 0.05, 0.08, 1 << 3).is_none());
        assert!(panel_rims(&positions, &indices, &parts, f32::NAN, 0.08, 1 << 3).is_none());
        let mut high = parts.clone();
        high[0] = 32;
        assert!(panel_rims(&positions, &indices, &high, 0.55, 0.08, 1 << 3).is_none());
    }
}
