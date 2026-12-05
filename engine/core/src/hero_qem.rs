//! Reduce a closed, welded exterior while carrying paired semantic edges.
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};

use crate::bake::{v_cross, v_dot, v_sub};

type Point = [f32; 3];
type Quadric = [f64; 10];

fn unit(p: Point) -> Option<Point> {
    let length = v_dot(p, p).sqrt();
    (length.is_finite() && length > 0.0).then(|| p.map(|x| x / length))
}

fn add_plane(q: &mut Quadric, n: Point, p: Point, weight: f64) {
    let [x, y, z] = n.map(f64::from);
    let [a, b, c] = p.map(f64::from);
    let w = -(x * a + y * b + z * c);
    let terms = [
        x * x,
        x * y,
        x * z,
        y * y,
        y * z,
        z * z,
        x * w,
        y * w,
        z * w,
        w * w,
    ];
    for (out, term) in q.iter_mut().zip(terms) {
        *out += term * weight;
    }
}

fn value(q: &Quadric, p: Point) -> f64 {
    let [x, y, z] = p.map(f64::from);
    let [a, b, c, d, e, f, g, h, i, j] = *q;
    a * x * x
        + d * y * y
        + f * z * z
        + 2.0 * (b * x * y + c * x * z + e * y * z + g * x + h * y + i * z)
        + j
}

fn minimum(q: &Quadric) -> Option<Point> {
    let [a, b, c, d, e, f, g, h, i, _] = *q;
    let [ad, bd, cd, dd, ed, fd] = [
        d * f - e * e,
        c * e - b * f,
        b * e - c * d,
        a * f - c * c,
        b * c - a * e,
        a * d - b * b,
    ];
    let det = a * ad + b * bd + c * cd;
    let scale = a.max(d).max(f);
    (det > 1e-12 * scale.powi(3)).then(|| {
        [
            ad * g + bd * h + cd * i,
            bd * g + dd * h + ed * i,
            cd * g + ed * h + fd * i,
        ]
        .map(|x| (-x / det) as f32)
    })
}

#[derive(Default)]
struct Vertex {
    p: Point,
    q: Quadric,
    faces: Vec<usize>,
    labels: u16,
    parts: u32,
    fixed: bool,
    generation: u32,
}

#[derive(Clone, Copy)]
struct Face {
    ids: [usize; 3],
    label: u8,
    part: u8,
    normal: Point,
}

#[inline]
fn face_tag(label: u8, part: u8) -> u8 {
    (part << 3) | (label & 7)
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct TagSet {
    items: [u8; 8],
    len: u8,
    overflow: bool,
}

impl TagSet {
    fn new() -> Self {
        Self {
            items: [0; 8],
            len: 0,
            overflow: false,
        }
    }

    fn insert(&mut self, tag: u8) {
        let n = usize::from(self.len);
        if self.items[..n].contains(&tag) {
            return;
        }
        if n < self.items.len() {
            self.items[n] = tag;
            self.len += 1;
            self.items[..n + 1].sort_unstable();
        } else {
            self.overflow = true;
        }
    }

    fn contains(&self, tag: u8) -> bool {
        self.items[..usize::from(self.len)].contains(&tag)
    }

    fn is_subset_of(&self, other: &Self) -> bool {
        !self.overflow
            && !other.overflow
            && self.items[..usize::from(self.len)]
                .iter()
                .all(|&t| other.contains(t))
    }
}

struct Collapse {
    a: usize,
    b: usize,
    generations: [u32; 2],
    p: Point,
    error: f64,
    choices: [Option<Point>; 4],
    priority: f64,
}

impl Ord for Collapse {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .error
            .total_cmp(&self.error)
            .then_with(|| other.a.cmp(&self.a))
            .then_with(|| other.b.cmp(&self.b))
    }
}
impl PartialOrd for Collapse {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl PartialEq for Collapse {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for Collapse {}

struct Mesh {
    vertices: Vec<Vertex>,
    faces: Vec<Option<Face>>,
}

const CORNER_COS: f32 = 0.573_576_45; // cos(55°)

impl Mesh {
    fn new(points: &[Point], source: &[[u32; 3]], labels: &[u8], parts: &[u8]) -> Option<Self> {
        let mut mesh = Self {
            vertices: Vec::new(),
            faces: Vec::with_capacity(source.len()),
        };
        let mut weld = HashMap::new();
        let mut edges = HashMap::<_, (usize, bool)>::new();
        let mut paired = Vec::with_capacity(source.len() * 3 / 2);
        for (face, ((&raw, &label), &part)) in source.iter().zip(labels).zip(parts).enumerate() {
            let mut ids = [0; 3];
            for (id, raw) in ids.iter_mut().zip(raw) {
                let p = *points.get(raw as usize)?;
                if p.iter().any(|x| !x.is_finite() || x.abs() > 32768.0) {
                    return None;
                }
                let key = p.map(|x| (f64::from(x) * 1000.0 + 0.5).floor() as i32);
                *id = *weld.entry(key).or_insert_with(|| {
                    let id = mesh.vertices.len();
                    mesh.vertices.push(Vertex {
                        p,
                        ..Vertex::default()
                    });
                    id
                });
            }
            let [a, b, c] = ids.map(|id| mesh.vertices[id].p);
            let cross = v_cross(v_sub(b, a), v_sub(c, a));
            let normal = unit(cross)?;
            for id in ids {
                let v = &mut mesh.vertices[id];
                v.faces.push(face);
                v.labels |= 1 << label;
                v.parts |= 1u32 << part;
            }
            mesh.faces.push(Some(Face {
                ids,
                normal,
                label,
                part,
            }));
            for (a, b) in [(ids[0], ids[1]), (ids[1], ids[2]), (ids[2], ids[0])] {
                let edge = (a.min(b), a.max(b));
                if let Some((other, forward)) = edges.remove(&edge) {
                    if (a < b) == forward {
                        return None;
                    }
                    paired.push((edge, [other, face]));
                } else {
                    edges.insert(edge, (face, a < b));
                }
            }
        }
        if !edges.is_empty() {
            return None;
        }
        paired.sort_unstable_by_key(|&(edge, _)| edge);
        if paired.windows(2).any(|pair| pair[0].0 == pair[1].0) {
            return None;
        }
        let mut boundary = vec![Vec::new(); mesh.vertices.len()];
        for &((a, b), [f, g]) in &paired {
            let [f, g] = [mesh.faces[f]?, mesh.faces[g]?];
            let semantic = f.label != g.label || f.part != g.part;
            if semantic {
                boundary[a].push(b);
                boundary[b].push(a);
            }
        }
        // Protect sharp corners on already-resolved edges. Small facets
        // still need the longer arc estimate after fairing.
        for (id, neighbors) in boundary.iter().enumerate() {
            let &[a, b] = neighbors.as_slice() else {
                continue;
            };
            let p = mesh.vertices[id].p;
            let incoming = v_sub(p, mesh.vertices[a].p);
            let outgoing = v_sub(mesh.vertices[b].p, p);
            let span = v_dot(incoming, incoming).min(v_dot(outgoing, outgoing));
            if span >= 1.0 {
                mesh.vertices[id].fixed = v_dot(unit(incoming)?, unit(outgoing)?) < CORNER_COS;
            }
        }
        // Fair the source cut before fitting crease planes and locking traced corners.
        mesh.smooth_semantic_edges(8, 0.28);
        for face in mesh.faces.iter_mut().flatten() {
            let [a, b, c] = face.ids.map(|id| mesh.vertices[id].p);
            let cross = v_cross(v_sub(b, a), v_sub(c, a));
            face.normal = unit(cross)?;
            let area = f64::from(v_dot(cross, face.normal)) * 0.5;
            for id in face.ids {
                add_plane(&mut mesh.vertices[id].q, face.normal, a, area);
            }
        }
        for &((a, b), [f, g]) in &paired {
            let [f, g] = [mesh.faces[f]?, mesh.faces[g]?];
            let semantic = f.label != g.label || f.part != g.part;
            // A perpendicular plane through a crease penalizes drift without
            // obliging the output to keep every small facet vertex.
            let p = mesh.vertices[a].p;
            let edge = v_sub(mesh.vertices[b].p, p);
            let length_squared = f64::from(v_dot(edge, edge));
            if semantic || v_dot(f.normal, g.normal) < std::f32::consts::FRAC_1_SQRT_2 {
                for n in [f.normal, g.normal] {
                    if let Some(crease) = unit(v_cross(edge, n)) {
                        let weight = length_squared * if semantic { 8.0 } else { 2.0 };
                        for id in [a, b] {
                            add_plane(&mut mesh.vertices[id].q, crease, p, weight);
                        }
                    }
                }
            }
            // A view tangency constrains the projected edge even if the
            // surface is smooth across it, e.g. a curved wheel arch lip.
            for axis in 0..3 {
                if f.normal[axis].is_sign_positive() == g.normal[axis].is_sign_positive() {
                    continue;
                }
                let view = std::array::from_fn(|i| if i == axis { 1.0 } else { 0.0 });
                if let Some(outline) = unit(v_cross(edge, view)) {
                    for id in [a, b] {
                        add_plane(&mut mesh.vertices[id].q, outline, p, length_squared * 0.35);
                    }
                }
            }
        }
        for (id, neighbors) in boundary.iter().enumerate() {
            let v = &mesh.vertices[id];
            let v_tags = mesh.vertex_tags(id);
            mesh.vertices[id].fixed = v.fixed || match neighbors.as_slice() {
                [] => false,
                &[a, b] if v_tags.len == 2 && !v_tags.overflow => {
                    let point_on_boundary = |mut next: usize| {
                        // Estimate each tangent over the distance of the review
                        // tolerance. A turn across one micro-facet is a poor
                        // measure of a corner in the traced feature.
                        let mut previous = id;
                        let mut remaining = 2.2;
                        loop {
                            let from = mesh.vertices[previous].p;
                            let to = mesh.vertices[next].p;
                            let edge = v_sub(to, from);
                            let length = v_dot(edge, edge).sqrt();
                            if length >= remaining {
                                break std::array::from_fn(|i| {
                                    from[i] + edge[i] * remaining / length
                                });
                            }
                            let [u, w] = boundary[next].as_slice() else {
                                break to;
                            };
                            remaining -= length;
                            let onward = if *u == previous { *w } else { *u };
                            if onward == id {
                                break to;
                            }
                            previous = next;
                            next = onward;
                        }
                    };
                    let p = unit(v_sub(v.p, point_on_boundary(a)))?;
                    let r = unit(v_sub(point_on_boundary(b), v.p))?;
                    v_dot(p, r) < CORNER_COS
                }
                _ => true,
            };
        }
        Some(mesh)
    }

    fn vertex_tags(&self, id: usize) -> TagSet {
        let mut set = TagSet::new();
        for f in self.vertices[id].faces.iter().flatten_faces(&self.faces) {
            set.insert(face_tag(f.label, f.part));
        }
        set
    }

    fn candidate(&self, a: usize, b: usize) -> Option<Collapse> {
        let [u, v] = [&self.vertices[a], &self.vertices[b]];
        if u.faces.is_empty() || v.faces.is_empty() {
            return None;
        }
        let edge_vec = v_sub(u.p, v.p);
        let micro_edge = v_dot(edge_vec, edge_vec) < 0.15 * 0.15;
        if v.fixed && !micro_edge {
            return None;
        }
        let interior = v.labels.count_ones() == 1 && v.parts.count_ones() == 1;
        if interior {
            if (u.labels & v.labels) == 0 || (u.parts & v.parts) == 0 {
                return None;
            }
        } else if (u.labels & v.labels) != v.labels || (u.parts & v.parts) != v.parts {
            return None;
        }
        let u_tags = self.vertex_tags(a);
        let v_tags = self.vertex_tags(b);
        if !v_tags.is_subset_of(&u_tags) {
            return None;
        }
        let mut edge_tags = TagSet::new();
        for &i in &v.faces {
            let f = self.faces[i]?;
            if f.ids.contains(&a) {
                edge_tags.insert(face_tag(f.label, f.part));
            }
        }
        if edge_tags != v_tags {
            return None;
        }

        let q = std::array::from_fn(|i| u.q[i] + v.q[i]);
        let middle = std::array::from_fn(|i| (u.p[i] + v.p[i]) * 0.5);
        let stationary = u.fixed || u_tags != v_tags;
        let options = [
            Some(u.p),
            (!stationary).then_some(v.p),
            (!stationary).then_some(middle),
            if !stationary && interior {
                // Keep extrapolated minimizers off long, nearly flat slivers.
                minimum(&q).filter(|&p| {
                    let offset = v_sub(p, middle);
                    let edge = v_sub(u.p, v.p);
                    v_dot(offset, offset) <= v_dot(edge, edge) * 0.25
                })
            } else {
                None
            },
        ];
        let mut ordered = options.map(|p| p.map(|p| (p, value(&q, p).max(0.0))));
        ordered.sort_by(|a, b| {
            a.map_or(f64::INFINITY, |(_, e)| e)
                .total_cmp(&b.map_or(f64::INFINITY, |(_, e)| e))
        });
        let (p, error) = ordered[0]?;
        let priority = if interior { 1.0 } else { 0.12 };
        Some(Collapse {
            a,
            b,
            p,
            error: error * priority,
            priority,
            choices: ordered.map(|choice| choice.map(|(point, _)| point)),
            generations: [u.generation, v.generation],
        })
    }

    fn neighbors(&self, id: usize) -> Vec<usize> {
        let mut result: Vec<_> = self.vertices[id]
            .faces
            .iter()
            .flatten_faces(&self.faces)
            .flat_map(|f| f.ids)
            .filter(|&other| other != id)
            .collect();
        result.sort_unstable();
        result.dedup();
        result
    }

    fn smooth_semantic_edges(&mut self, passes: usize, limit: f32) {
        let original: Vec<_> = self.vertices.iter().map(|v| v.p).collect();
        let mut seams = Vec::new();
        for (id, vertex) in self.vertices.iter().enumerate() {
            if vertex.fixed {
                continue;
            }
            let tags = self.vertex_tags(id);
            if tags.len != 2 || tags.overflow {
                continue;
            }
            // Skip badge/plate boundaries so exact badge/plate shapes stay sharp.
            if (vertex.labels & (1 << 6)) != 0 {
                continue;
            }
            let mut normal = [0.0; 3];
            let mut edges = Vec::new();
            for face in vertex.faces.iter().flatten_faces(&self.faces) {
                let [a, b, c] = face.ids.map(|i| original[i]);
                let area_normal = v_cross(v_sub(b, a), v_sub(c, a));
                for axis in 0..3 {
                    normal[axis] += area_normal[axis];
                }
                let tag = face_tag(face.label, face.part);
                for other in face.ids.into_iter().filter(|&other| other != id) {
                    edges.push((other, tag));
                }
            }
            edges.sort_unstable();
            let neighbors: Vec<_> = edges
                .chunks_exact(2)
                .filter_map(|pair| {
                    let [(a, first), (b, second)] = pair else {
                        return None;
                    };
                    (a == b && first != second).then_some(*a)
                })
                .collect();
            if let ([a, b], Some(normal)) = (neighbors.as_slice(), unit(normal)) {
                seams.push((id, *a, *b, normal));
            }
        }
        for pass in 0..passes {
            let previous: Vec<_> = self.vertices.iter().map(|v| v.p).collect();
            for &(id, a, b, normal) in &seams {
                let p = previous[id];
                let weight = if pass % 2 == 0 { 0.62 } else { -0.32 };
                // Weight the chord by the lengths of the two incident edges.
                let left = v_sub(previous[a], p);
                let right = v_sub(previous[b], p);
                let length_a = v_dot(left, left).sqrt();
                let length_b = v_dot(right, right).sqrt();
                let t = length_a / (length_a + length_b);
                let delta = std::array::from_fn(|i| {
                    previous[a][i] + t * (previous[b][i] - previous[a][i]) - p[i]
                });
                let across = v_dot(delta, normal);
                let drift = std::array::from_fn(|i| {
                    p[i] - original[id][i] + weight * (delta[i] - normal[i] * across)
                });
                let scale = limit / v_dot(drift, drift).sqrt().max(limit);
                let target: Point = std::array::from_fn(|i| original[id][i] + drift[i] * scale);
                for fraction in [1.0, 0.5, 0.25] {
                    let next = std::array::from_fn(|i| p[i] + fraction * (target[i] - p[i]));
                    let valid = self.vertices[id]
                        .faces
                        .iter()
                        .flatten_faces(&self.faces)
                        .all(|f| {
                            let [a, b, c] = f
                                .ids
                                .map(|i| if i == id { next } else { self.vertices[i].p });
                            let [x, y, z] = f.ids.map(|i| original[i]);
                            let was = v_cross(v_sub(y, x), v_sub(z, x));
                            v_dot(v_cross(v_sub(b, a), v_sub(c, a)), was) > 0.08 * v_dot(was, was)
                        });
                    if valid {
                        self.vertices[id].p = next;
                        break;
                    }
                }
            }
        }
    }

    fn fair_panels(&mut self) {
        const AGREE: f32 = 0.927_183_87; // cos(22°)
        const LIMIT: f32 = 0.12; // Cumulative travel, in fine cells.
        let original: Vec<_> = self.vertices.iter().map(|v| v.p).collect();
        let mut panels = Vec::new();
        for (id, vertex) in self.vertices.iter().enumerate() {
            if vertex.fixed
                || vertex.faces.is_empty()
                || vertex.parts.count_ones() != 1
                || !matches!(vertex.labels, 1 | 2)
            {
                continue;
            }
            let normals: Vec<_> = vertex
                .faces
                .iter()
                .flatten_faces(&self.faces)
                .map(|f| {
                    let [a, b, c] = f.ids.map(|i| original[i]);
                    v_cross(v_sub(b, a), v_sub(c, a))
                })
                .collect();
            let directions: Vec<_> = normals.iter().copied().filter_map(unit).collect();
            if normals.len() != directions.len()
                || directions.iter().enumerate().any(|(i, &a)| {
                    directions[..i].iter().any(|&b| v_dot(a, b) < AGREE)
                })
            {
                continue;
            }
            let area = std::array::from_fn(|axis| normals.iter().map(|n| n[axis]).sum());
            if let Some(normal) = unit(area) {
                panels.push((id, self.neighbors(id), normal));
            }
        }
        for _ in 0..4 {
            let previous: Vec<_> = self.vertices.iter().map(|v| v.p).collect();
            for (id, neighbors, normal) in &panels {
                let id = *id;
                let p = previous[id];
                let delta = std::array::from_fn(|axis| {
                    neighbors.iter().map(|&i| previous[i][axis] - p[axis]).sum::<f32>()
                        / neighbors.len() as f32
                });
                let across = v_dot(delta, *normal);
                let drift = std::array::from_fn(|i| {
                    p[i] - original[id][i] + 0.20 * (delta[i] - normal[i] * across)
                });
                let scale = LIMIT / v_dot(drift, drift).sqrt().max(LIMIT);
                let next = std::array::from_fn(|i| original[id][i] + drift[i] * scale);
                let valid = self.vertices[id]
                    .faces
                    .iter()
                    .flatten_faces(&self.faces)
                    .all(|f| {
                        let [a, b, c] = f.ids.map(|i| if i == id { next } else { self.vertices[i].p });
                        let [x, y, z] = f.ids.map(|i| original[i]);
                        let was = v_cross(v_sub(y, x), v_sub(z, x));
                        v_dot(v_cross(v_sub(b, a), v_sub(c, a)), was) > 0.25 * v_dot(was, was)
                    });
                if valid {
                    self.vertices[id].p = next;
                }
            }
        }
    }

    fn apply(&mut self, c: &Collapse) -> Option<Vec<usize>> {
        let Collapse { a, b, p, .. } = *c;
        let ring_a = self.neighbors(a);
        let ring_b = self.neighbors(b);
        // The closed surface link condition rules out pinches and merges of
        // holes. Check local face uniqueness even for a four-face component.
        if ring_b
            .iter()
            .filter(|v| ring_a.binary_search(v).is_ok())
            .count()
            != 2
        {
            return None;
        }

        let affected: Vec<_> = self.vertices[a]
            .faces
            .iter()
            .copied()
            .chain(
                self.vertices[b]
                    .faces
                    .iter()
                    .copied()
                    .filter(|i| !self.vertices[a].faces.contains(i)),
            )
            .collect();
        let mut replacements = Vec::with_capacity(affected.len());
        let mut keys = HashSet::new();
        let mut surviving_edge_tags = TagSet::new();
        let v_tags = self.vertex_tags(b);
        let max_edge_sq = 10.0 * 10.0;
        for i in affected {
            let mut f = self.faces[i]?;
            if f.ids.contains(&a) && f.ids.contains(&b) {
                surviving_edge_tags.insert(face_tag(f.label, f.part));
                replacements.push((i, None));
                continue;
            }
            f.ids = f.ids.map(|id| if id == b { a } else { id });
            let [x, y, z] = f
                .ids
                .map(|id| if id == a { p } else { self.vertices[id].p });
            let normal = unit(v_cross(v_sub(y, x), v_sub(z, x)))?;
            // Retain original winding even after multiple edits to a face.
            if v_dot(f.normal, normal) < 0.25 {
                return None;
            }
            let mut key = f.ids;
            key.sort_unstable();
            if !keys.insert(key) {
                return None;
            }

            if f.label == 0 {
                for id in f.ids.into_iter().filter(|&id| id != a) {
                    let delta = v_sub(p, self.vertices[id].p);
                    if v_dot(delta, delta) > max_edge_sq {
                        return None;
                    }
                }
            }
            replacements.push((i, Some(f)));
        }
        if surviving_edge_tags != v_tags {
            return None;
        }
        self.vertices[a].p = p;
        for i in 0..10 {
            self.vertices[a].q[i] += self.vertices[b].q[i];
        }
        self.vertices[a].faces.clear();
        self.vertices[b].faces.clear();
        for (id, f) in replacements {
            if let Some(face) = f {
                self.vertices[a].faces.push(id);
                debug_assert!(face.ids.contains(&a));
            } else {
                let third = self.faces[id]?
                    .ids
                    .into_iter()
                    .find(|&id| id != a && id != b)?;
                self.vertices[third].faces.retain(|&i| i != id);
            }
            self.faces[id] = f;
        }

        let mut changed = ring_a;
        changed.extend(ring_b);
        changed.sort_unstable();
        changed.dedup();
        for &id in &changed {
            self.vertices[id].generation += 1;
        }
        Some(changed)
    }
}

trait FaceIds<'a>: Iterator<Item = &'a usize> + Sized {
    fn flatten_faces(self, faces: &'a [Option<Face>]) -> impl Iterator<Item = Face> {
        self.filter_map(|&i| faces[i])
    }
}
impl<'a, I: Iterator<Item = &'a usize>> FaceIds<'a> for I {}

#[derive(Default)]
pub(crate) struct Reduced {
    pub points: Vec<Point>,
    pub faces: Vec<[u32; 3]>,
    pub labels: Vec<u8>,
    pub parts: Vec<u8>,
}

/// How much room the QEM heap of candidate collapses may take (#584).
#[derive(Clone, Copy)]
struct HeapLimit {
    /// Most entries it ever holds.
    entries: usize,
    /// Room kept free beyond the first fill for one collapse's re-pushed candidates (both directions around the new
    /// vertex).
    slack: usize,
}

/// Most bytes the QEM heap reserves: one wasm32 allocation stops at 2 GiB, and the mesh needs the rest of the 4 GiB.
const HEAP_BYTES_MAX: usize = 3 << 29;
const HEAP_LIMIT: HeapLimit = HeapLimit {
    entries: HEAP_BYTES_MAX / std::mem::size_of::<Collapse>(),
    slack: 1 << 16,
};

/// The QEM heap of candidate collapses, reserved once and never past `cap` entries.
struct Candidates {
    heap: BinaryHeap<Collapse>,
    cap: usize,
    /// The most entries it has held.
    peak: usize,
}

impl Candidates {
    /// An empty heap with room for `cap` entries, or `None` when that cannot be reserved.
    fn with_cap(cap: usize) -> Option<Self> {
        let mut heap = BinaryHeap::new();
        heap.try_reserve_exact(cap).ok()?;
        Some(Self { heap, cap, peak: 0 })
    }

    /// Drops the entries whose endpoints changed since they were pushed: the pop loop skips those anyway.
    fn purge(&mut self, mesh: &Mesh) {
        self.heap
            .retain(|c| c.generations == [mesh.vertices[c.a].generation, mesh.vertices[c.b].generation]);
    }

    /// Pushes `c` (nothing for `None`), purging first when the heap is full; false when it is still full.
    fn push(&mut self, mesh: &Mesh, c: Option<Collapse>) -> bool {
        let Some(c) = c else {
            return true;
        };
        if self.heap.len() >= self.cap {
            self.purge(mesh);
            if self.heap.len() >= self.cap {
                return false;
            }
        }
        self.heap.push(c);
        self.peak = self.peak.max(self.heap.len());
        true
    }
}

pub(crate) fn reduce(
    points: &[Point],
    faces: &[[u32; 3]],
    labels: &[u8],
    parts: &[u8],
    target: usize,
) -> Option<Reduced> {
    reduce_within(points, faces, labels, parts, target, HEAP_LIMIT).map(|(reduced, _)| reduced)
}

/// `reduce` with its heap held to `limit`; also answers the most entries the heap held. `None` (never a panic, which
/// would end the wasm instance) for bad input, a source whose first fill does not fit the limit, or a heap that
/// cannot be reserved or stays full after a purge.
fn reduce_within(
    points: &[Point],
    faces: &[[u32; 3]],
    labels: &[u8],
    parts: &[u8],
    target: usize,
    limit: HeapLimit,
) -> Option<(Reduced, usize)> {
    if labels.len() != faces.len()
        || parts.len() != faces.len()
        || labels.iter().any(|&l| l > 6 || l == 5)
        || parts.iter().any(|&p| p > crate::hero_preqem::MAX_PART_ID)
        || target < 4
    {
        return None;
    }
    let mut mesh = Mesh::new(points, faces, labels, parts)?;
    // The heap is reserved once and never grows: at millions of source faces a doubling would need the old and new
    // buffers at once, past wasm32's 4 GB (#584). Twice the first fill leaves room for the re-pushed candidates, all
    // of it inside `limit.entries`; stale entries are purged before it would fill, and a purge only drops entries the
    // pop loop skips anyway, so the result does not change.
    let first: usize = (0..mesh.vertices.len()).map(|a| mesh.neighbors(a).len()).sum();
    if first.checked_add(limit.slack)? > limit.entries {
        return None;
    }
    let cap = first
        .saturating_mul(2)
        .saturating_add(limit.slack)
        .min(limit.entries);
    let mut candidates = Candidates::with_cap(cap)?;
    // Consider both directions since a protected endpoint may only survive.
    for a in 0..mesh.vertices.len() {
        for b in mesh.neighbors(a) {
            if !candidates.push(&mesh, mesh.candidate(a, b)) {
                return None;
            }
        }
    }
    let mut remaining = faces.len();
    while remaining > target {
        let Some(mut c) = candidates.heap.pop() else {
            break;
        };
        let [u, v] = [&mesh.vertices[c.a], &mesh.vertices[c.b]];
        if c.generations != [u.generation, v.generation] {
            continue;
        }
        let q = std::array::from_fn(|i| u.q[i] + v.q[i]);
        if let Some(changed) = mesh.apply(&c) {
            remaining -= 2;
            for &a in &changed {
                for b in mesh.neighbors(a) {
                    if !candidates.push(&mesh, mesh.candidate(a, b))
                        || (changed.binary_search(&b).is_err() && !candidates.push(&mesh, mesh.candidate(b, a)))
                    {
                        return None;
                    }
                }
            }
            // Stale heap entries outnumber current edges late in the bake, or fill its fixed room.
            if candidates.heap.len() > remaining * 10 || candidates.heap.len() + limit.slack > cap {
                candidates.purge(&mesh);
            }
        } else {
            // Give the next point its own heap priority rather than accepting
            // an expensive endpoint at the failed minimizer's cost.
            c.choices.rotate_left(1);
            c.choices[3] = None;
            if let Some(p) = c.choices[0] {
                c.p = p;
                c.error = value(&q, p).max(0.0) * c.priority;
                // One was just popped, so this never needs a purge.
                if !candidates.push(&mesh, Some(c)) {
                    return None;
                }
            }
        }
    }
    // Keep the late pass inside the remaining error budget after pre-QEM fairing.
    mesh.smooth_semantic_edges(16, 0.12);
    mesh.fair_panels();
    let mut result = Reduced::default();
    let mut remap = vec![u32::MAX; mesh.vertices.len()];
    for f in mesh.faces.into_iter().flatten() {
        let ids = f.ids.map(|id| {
            if remap[id] == u32::MAX {
                remap[id] = result.points.len() as u32;
                result.points.push(mesh.vertices[id].p);
            }
            remap[id]
        });
        result.faces.push(ids);
        result.labels.push(f.label);
        result.parts.push(f.part);
    }
    Some((result, candidates.peak))
}

fn from_half(bits: u16) -> f32 {
    let sign = u32::from(bits & 0x8000) << 16;
    let exponent = u32::from((bits >> 10) & 31);
    let fraction = u32::from(bits & 1023);
    if exponent == 0 {
        return (fraction as f32 * (1.0 / 16_777_216.0)).copysign(f32::from_bits(sign));
    }
    f32::from_bits(sign | ((exponent + 112) << 23) | (fraction << 13))
}

pub(crate) fn quantize(points: &[Point], faces: &[[u32; 3]]) -> Option<Vec<Point>> {
    let mut rings = vec![Vec::new(); points.len()];
    let mut normals = Vec::with_capacity(faces.len());
    for (face, ids) in faces.iter().enumerate() {
        let [a, b, c] = [
            *points.get(ids[0] as usize)?,
            *points.get(ids[1] as usize)?,
            *points.get(ids[2] as usize)?,
        ];
        for &id in ids {
            rings[id as usize].push(face);
        }
        normals.push(unit(v_cross(v_sub(b, a), v_sub(c, a)))?);
    }
    let key_of = |p: Point| {
        p.map(|v| {
            if v == 0.0 {
                0
            } else {
                crate::hero_format::half(v)
            }
        })
    };
    let mut keys: Vec<_> = points.iter().copied().map(key_of).collect();
    let mut rounded: Vec<_> = keys.iter().map(|key| key.map(from_half)).collect();
    let mut counts = HashMap::<_, usize>::new();
    for &key in &keys {
        *counts.entry(key).or_default() += 1;
    }
    let valid = |face: usize, id: usize, p: Point, rounded: &[Point]| {
        let [a, b, c] = faces[face].map(|i| {
            if i as usize == id {
                p
            } else {
                rounded[i as usize]
            }
        });
        v_dot(v_cross(v_sub(b, a), v_sub(c, a)), normals[face]) > 0.0
    };
    for radius in [1i32, 2, 3] {
        let mut changed = true;
        let mut passes = 0;
        while changed && passes < 4 {
            changed = false;
            passes += 1;
            for id in 0..points.len() {
                let key = keys[id];
                let current = rings[id]
                    .iter()
                    .filter(|&&face| !valid(face, id, rounded[id], &rounded))
                    .count();
                let collision = counts[&key] > 1;
                if current == 0 && !collision {
                    continue;
                }
                let mut best = None;
                for x in -radius..=radius {
                    for y in -radius..=radius {
                        for z in -radius..=radius {
                            let other = [x, y, z];
                            let candidate: [u16; 3] = std::array::from_fn(|i| {
                                (i32::from(key[i]) + other[i]).clamp(0, 0xffff) as u16
                            });
                            if candidate.iter().any(|&h| h & 0x7c00 == 0x7c00)
                                || counts.get(&candidate).is_some_and(|&n| n != 0)
                            {
                                continue;
                            }
                            let p = candidate.map(from_half);
                            let offset = v_sub(p, points[id]);
                            let distance = v_dot(offset, offset);
                            if !distance.is_finite() || distance > 0.18 * 0.18 {
                                continue;
                            }
                            let wrong = rings[id]
                                .iter()
                                .filter(|&&face| !valid(face, id, p, &rounded))
                                .count();
                            if wrong > current || (wrong == current && !collision) {
                                continue;
                            }
                            if best
                                .as_ref()
                                .is_none_or(|&(_, _, e, d)| (wrong, distance) < (e, d))
                            {
                                best = Some((candidate, p, wrong, distance));
                            }
                        }
                    }
                }
                if let Some((next, p, _, _)) = best {
                    *counts.get_mut(&key)? -= 1;
                    *counts.entry(next).or_default() += 1;
                    rounded[id] = p;
                    keys[id] = next;
                    changed = true;
                }
            }
        }
        if counts.values().all(|&n| n <= 1)
            && (0..faces.len()).all(|i| valid(i, usize::MAX, [0.0; 3], &rounded))
        {
            return Some(rounded);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Closed subdivided cube on `[0, n]^3` split into distinct `(label, partId)` panels.
    fn multi_part_box(n: usize) -> (Vec<Point>, Vec<[u32; 3]>, Vec<u8>, Vec<u8>) {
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
        let mut labels = Vec::new();
        let mut parts = Vec::new();
        let mut emit = |a: u32, b: u32, c: u32, d: u32, label: u8, part: u8| {
            faces.push([a, b, c]);
            faces.push([a, c, d]);
            labels.extend([label, label]);
            parts.extend([part, part]);
        };
        for i in 0..n {
            for j in 0..n {
                // +Y top face: split paint (label=0) into HOOD (part=3) for x>=n/2 vs BODY (part=0) for x<n/2
                let a = v_id(i, n, j, &mut points);
                let b = v_id(i, n, j + 1, &mut points);
                let c = v_id(i + 1, n, j + 1, &mut points);
                let d = v_id(i + 1, n, j, &mut points);
                emit(a, b, c, d, 0, if i >= n / 2 { 3 } else { 0 });
                // -Y bottom face: trim (label=2, part=0)
                let a = v_id(i, 0, j, &mut points);
                let b = v_id(i + 1, 0, j, &mut points);
                let c = v_id(i + 1, 0, j + 1, &mut points);
                let d = v_id(i, 0, j + 1, &mut points);
                emit(a, b, c, d, 2, 0);
                // +Z side: paint DOOR_FR (part=6) for x>=n/2 vs BODY (part=0)
                let a = v_id(i, j, n, &mut points);
                let b = v_id(i + 1, j, n, &mut points);
                let c = v_id(i + 1, j + 1, n, &mut points);
                let d = v_id(i, j + 1, n, &mut points);
                emit(a, b, c, d, 0, if i >= n / 2 { 6 } else { 0 });
                // -Z side: paint DOOR_FL (part=5) for x>=n/2 vs BODY (part=0)
                let a = v_id(i, j, 0, &mut points);
                let b = v_id(i, j + 1, 0, &mut points);
                let c = v_id(i + 1, j + 1, 0, &mut points);
                let d = v_id(i + 1, j, 0, &mut points);
                emit(a, b, c, d, 0, if i >= n / 2 { 5 } else { 0 });
                // +X front: FRONT_BUMPER (part=1), GLASS (label=1, part=11) on upper half
                let a = v_id(n, i, j, &mut points);
                let b = v_id(n, i + 1, j, &mut points);
                let c = v_id(n, i + 1, j + 1, &mut points);
                let d = v_id(n, i, j + 1, &mut points);
                if i >= n / 2 {
                    emit(a, b, c, d, 1, 11);
                } else {
                    emit(a, b, c, d, 0, 1);
                }
                // -X rear: TAILGATE (part=4)
                let a = v_id(0, i, j, &mut points);
                let b = v_id(0, i, j + 1, &mut points);
                let c = v_id(0, i + 1, j + 1, &mut points);
                let d = v_id(0, i + 1, j, &mut points);
                emit(a, b, c, d, 0, 4);
            }
        }
        (points, faces, labels, parts)
    }

    #[test]
    fn qem_preserves_label_and_part_boundaries_without_bleed() {
        let (points, faces, labels, parts) = multi_part_box(6);
        let reduced = reduce(&points, &faces, &labels, &parts, 48).expect("qem succeeds");
        assert!(reduced.faces.len() < faces.len());
        assert_eq!(reduced.faces.len(), reduced.labels.len());
        assert_eq!(reduced.faces.len(), reduced.parts.len());

        // Every original `(label, part)` region must survive and stay strictly within its domain.
        let mut seen = HashSet::new();
        for (f, &[a, b, c]) in reduced.faces.iter().enumerate() {
            let l = reduced.labels[f];
            let p = reduced.parts[f];
            assert!(p <= crate::hero_preqem::MAX_PART_ID);
            seen.insert((l, p));
            let pa = reduced.points[a as usize];
            let pb = reduced.points[b as usize];
            let pc = reduced.points[c as usize];
            let cx = (pa[0] + pb[0] + pc[0]) / 3.0;
            let cy = (pa[1] + pb[1] + pc[1]) / 3.0;
            // HOOD (part=3) sits strictly on x >= 3.0, y == 6.0; never bleeds into x < 3.0.
            if p == 3 {
                assert!(cx >= 2.95 && cy >= 5.95, "HOOD bled to ({cx}, {cy})");
            }
            // DOOR_FR (part=6) sits strictly on x >= 3.0.
            if p == 6 {
                assert!(cx >= 2.95, "DOOR_FR bled to x={cx}");
            }
            // GLASS_FIXED (label=1, part=11) stays strictly on y >= 3.0.
            if p == 11 {
                assert_eq!(l, 1);
                assert!(cy >= 2.95, "GLASS_FIXED bled to y={cy}");
            }
        }
        for pair in [(0, 0), (0, 1), (0, 3), (0, 4), (0, 5), (0, 6), (1, 11), (2, 0)] {
            assert!(seen.contains(&pair), "missing reduced (label, part) pair {pair:?}");
        }
        // Invalid partId (> 31) must be rejected without panicking.
        let mut bad_parts = parts;
        bad_parts[0] = 32;
        assert!(reduce(&points, &faces, &labels, &bad_parts, 48).is_none());
    }
    /// Directed edges of the box's welded mesh: what the heap's first fill is sized by.
    fn first_fill(points: &[Point], faces: &[[u32; 3]], labels: &[u8], parts: &[u8]) -> usize {
        let mesh = Mesh::new(points, faces, labels, parts).expect("mesh");
        (0..mesh.vertices.len()).map(|a| mesh.neighbors(a).len()).sum()
    }

    #[test]
    fn qem_heap_fits_its_byte_limit() {
        assert!(HEAP_LIMIT.entries * std::mem::size_of::<Collapse>() <= HEAP_BYTES_MAX);
    }

    /// A source whose first fill does not fit the heap's limit is refused, never reserved past the limit (on wasm32
    /// that allocation fails, and with panic = "abort" it ended the instance).
    #[test]
    fn qem_refuses_a_source_too_big_for_its_heap() {
        let (points, faces, labels, parts) = multi_part_box(6);
        let first = first_fill(&points, &faces, &labels, &parts);
        let tight = HeapLimit { entries: first + 7, slack: 8 };
        assert!(reduce_within(&points, &faces, &labels, &parts, 48, tight).is_none());
        let fits = HeapLimit { entries: first + 8, slack: 8 };
        assert!(reduce_within(&points, &faces, &labels, &parts, 48, fits).is_some());
    }

    /// Held to a heap barely bigger than its first fill, the reduction purges as it goes, never holds more than the
    /// limit, and gives the same mesh as with all the room it wants.
    #[test]
    fn qem_heap_never_exceeds_its_cap_and_purges_change_nothing() {
        let (points, faces, labels, parts) = multi_part_box(12);
        let target = 120;
        let first = first_fill(&points, &faces, &labels, &parts);
        let roomy = HeapLimit { entries: usize::MAX, slack: 1 << 16 };
        let (free, free_peak) = reduce_within(&points, &faces, &labels, &parts, target, roomy).expect("roomy qem");
        let tight = HeapLimit { entries: first + 8, slack: 8 };
        let (held, held_peak) = reduce_within(&points, &faces, &labels, &parts, target, tight).expect("tight qem");
        assert!(free_peak > tight.entries, "the roomy run must need more than the tight limit ({free_peak})");
        assert!(held_peak <= tight.entries, "heap held {held_peak} entries, limit {}", tight.entries);
        assert!(held.faces.len() < faces.len());
        assert_eq!(held.points, free.points);
        assert_eq!(held.faces, free.faces);
        assert_eq!(held.labels, free.labels);
        assert_eq!(held.parts, free.parts);
    }
}
