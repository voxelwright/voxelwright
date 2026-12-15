//! Offline hero topology. Attribute corners remain in the source mesh. Welding
//! here describes geometric connectivity only.
use std::cell::RefCell;
use std::collections::HashMap;

use crate::bake::{v_cross, v_dot, v_sub};

#[derive(Clone, Copy)]
struct Incidence {
    ends: [u32; 2],
    face: u32,
    forward: bool,
}

#[derive(Default)]
struct Component {
    first_face: usize,
    faces: u32,
    vertices: u32,
    edges: u32,
    bad_edges: u32,
}

fn root(parent: &mut [u32], mut id: u32) -> u32 {
    while parent[id as usize] != id {
        parent[id as usize] = parent[parent[id as usize] as usize];
        id = parent[id as usize];
    }
    id
}

fn same_edge(a: &Incidence, b: &Incidence) -> bool {
    a.ends == b.ends
}

/// Welds vertices closer than half a millimetre-cell (0.001 cells, rounded to nearest, ties toward +infinity)
/// and returns each vertex's welded id. `None` when a coordinate is not finite or out of range.
fn weld_positions(vertices: &[[f32; 3]]) -> Option<Vec<u32>> {
    let mut weld = HashMap::new();
    let mut welded = Vec::with_capacity(vertices.len());
    for vertex in vertices {
        let mut key = [0i32; 3];
        for (out, &coord) in key.iter_mut().zip(vertex) {
            let scaled = f64::from(coord) * 1000.0;
            if !scaled.is_finite() || scaled.abs() >= f64::from(i32::MAX) - 1.0 {
                return None;
            }
            // Match the mask tooling's round-to-nearest, ties toward +infinity.
            *out = (scaled + 0.5).floor() as i32;
        }
        let next = weld.len() as u32;
        welded.push(*weld.entry(key).or_insert(next));
    }
    Some(welded)
}

fn inspect(positions: &[f32], indices: &[u32]) -> Option<Topology> {
    let vertices = positions.as_chunks::<3>();
    let faces = indices.as_chunks::<3>();
    if !vertices.1.is_empty() || !faces.1.is_empty() || faces.0.is_empty() {
        return None;
    }
    let vertices = vertices.0;
    let faces = faces.0;
    let welded = weld_positions(vertices)?;

    let mut incidences = Vec::with_capacity(indices.len());
    for (face, corners) in faces.iter().enumerate() {
        let &[a, b, c] = corners;
        let [p, q, r] = [
            *vertices.get(a as usize)?,
            *vertices.get(b as usize)?,
            *vertices.get(c as usize)?,
        ];
        let cross = v_cross(v_sub(q, p), v_sub(r, p));
        let length = v_dot(cross, cross).sqrt();
        if length <= 0.0 || !length.is_finite() {
            return None;
        }
        for (a, b) in [(a, b), (b, c), (c, a)] {
            let lo = welded[a as usize];
            let hi = welded[b as usize];
            if lo == hi {
                return None;
            }
            let forward = lo < hi;
            incidences.push(Incidence {
                ends: if forward { [lo, hi] } else { [hi, lo] },
                face: face as u32,
                forward,
            });
        }
    }
    incidences.sort_unstable_by_key(|edge| (edge.ends, edge.face));

    let mut parent: Vec<u32> = (0..faces.len() as u32).collect();
    for edge in incidences.chunk_by(same_edge) {
        let first = edge.first()?.face;
        for incident in &edge[1..] {
            let main = root(&mut parent, first);
            let other = root(&mut parent, incident.face);
            parent[other as usize] = main;
        }
    }

    let mut root_to_component = vec![u32::MAX; faces.len()];
    let mut components = Vec::<Component>::new();
    let mut membership = Vec::with_capacity(faces.len());
    for face in 0..faces.len() {
        let root = root(&mut parent, face as u32) as usize;
        let id = &mut root_to_component[root];
        if *id == u32::MAX {
            *id = components.len() as u32;
            components.push(Component {
                first_face: face,
                ..Component::default()
            });
        }
        components[*id as usize].faces += 1;
        membership.push(*id);
    }

    // A vertex touched by separate edge-connected components counts once in each.
    let mut component_vertices: Vec<_> = incidences
        .iter()
        .flat_map(|edge| {
            let comp = membership[edge.face as usize];
            edge.ends.map(|vertex| (comp, vertex))
        })
        .collect();
    component_vertices.sort_unstable();
    component_vertices.dedup();
    for &(comp, _) in &component_vertices {
        components[comp as usize].vertices += 1;
    }

    for edge in incidences.chunk_by(same_edge) {
        let first = edge.first()?;
        let comp = membership[first.face as usize];
        components[comp as usize].edges += 1;
        let [a, b] = edge else {
            components[comp as usize].bad_edges += 1;
            continue;
        };
        if a.forward == b.forward {
            components[comp as usize].bad_edges += 1;
        }
    }

    let mut sorted: Vec<_> = (0..components.len()).collect();
    sorted.sort_unstable_by_key(|&id| {
        let component = &components[id];
        (std::cmp::Reverse(component.faces), component.first_face)
    });
    let mut rank = vec![0; components.len()];
    let mut summary = Vec::with_capacity(components.len() * 5);
    for (order, id) in sorted.into_iter().enumerate() {
        rank[id] = order as u32;
        let c = &components[id];
        summary.extend([
            c.faces,
            c.vertices,
            c.edges,
            c.bad_edges,
            c.first_face as u32,
        ]);
    }
    membership
        .iter_mut()
        .for_each(|id| *id = rank[*id as usize]);
    Some(Topology {
        summary,
        membership,
    })
}

/// What `largest_component` found: the faces of the largest edge-connected component and what it set aside.
pub(crate) struct Largest {
    pub faces: Vec<u32>,
    /// Faces the weld collapses (all corners differ in the source, two weld together), dropped before the pick.
    pub dropped_slivers: usize,
    /// Edges of the picked component that are not shared by exactly two oppositely wound faces, within the share
    /// `LARGEST_BAD_SHARE` allows.
    pub bad_edges: usize,
}

/// One bad edge in this many edges of the picked component is tolerated (integer division, so a mesh under 100,000
/// edges must be clean). Measured (#1002): the generated cars' bodies have 0 to 2 pinches in 7.4M edges (2.7e-7);
/// a real hole costs its whole border, tens of edges at the least.
const LARGEST_BAD_SHARE: usize = 100_000;

/// The faces of the largest edge-connected component, for a bake that keeps the body and sheds floating bits.
///
/// Two defects of the generated meshes are tolerated, with their counts returned, instead of failing the bake:
/// - Sliver faces whose corners all differ in the source but weld together (under 0.001 cells across): `inspect`
///   rejects the whole mesh for one (#1002: 4 faces of 4,997,800). They carry no surface, so they are dropped first.
/// - A few pinched edges (the weld can leave two thin sheets sharing an edge with four faces): the bake rasterises
///   triangles and seals leaks itself, and needs no manifold. More than `LARGEST_BAD_SHARE` of the edges is a real
///   hole or a broken mesh and is still rejected.
pub(crate) fn largest_component(positions: &[f32], indices: &[u32]) -> Option<Largest> {
    let (vertices, tail) = positions.as_chunks::<3>();
    if !tail.is_empty() || indices.len() % 3 != 0 {
        return None;
    }
    let welded = weld_positions(vertices)?;
    let mut kept = Vec::with_capacity(indices.len());
    for corners in indices.as_chunks::<3>().0 {
        let &[a, b, c] = corners;
        let [p, q, r] = [*vertices.get(a as usize)?, *vertices.get(b as usize)?, *vertices.get(c as usize)?];
        let cross = v_cross(v_sub(q, p), v_sub(r, p));
        let length = v_dot(cross, cross).sqrt();
        let [wa, wb, wc] = [welded[a as usize], welded[b as usize], welded[c as usize]];
        if wa == wb || wb == wc || wc == wa || length <= 0.0 || !length.is_finite() {
            continue;
        }
        kept.extend_from_slice(corners);
    }
    let dropped_slivers = (indices.len() - kept.len()) / 3;
    let topology = inspect(positions, &kept)?;
    let (edges, bad_edges) = (*topology.summary.get(2)? as usize, *topology.summary.get(3)? as usize);
    if bad_edges > edges / LARGEST_BAD_SHARE {
        return None;
    }
    let faces = kept
        .as_chunks::<3>().0.iter()
        .zip(topology.membership)
        .filter(|&(_, component)| component == 0)
        .flat_map(|(face, _)| face.iter().copied())
        .collect();
    Some(Largest { faces, dropped_slivers, bad_edges })
}

#[derive(Default)]
struct Topology {
    summary: Vec<u32>,
    membership: Vec<u32>,
}

#[derive(Default)]
struct Buffers {
    positions: Vec<f32>,
    indices: Vec<u32>,
    output: Topology,
    visible: Vec<u32>,
    views: Vec<u8>,
    votes: Vec<f32>,
    seeds: Vec<u8>,
    parts: Vec<u8>,
    reduced: crate::hero_qem::Reduced,
    source: Option<crate::hero_surface::Surface>,
    queries: Vec<[f32; 7]>,
    matches: Vec<[f32; 5]>,
    dims: [usize; 3],
    scale: usize,
}

thread_local! {
    static BUFFERS: RefCell<Buffers> = RefCell::new(Buffers::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_topology_room(vertices: usize, triangles: usize) -> *mut f32 {
    if crate::bake::source_size_error(vertices, triangles).is_some() {
        return std::ptr::null_mut();
    }
    BUFFERS.with_borrow_mut(|b| {
        b.source = None;
        b.visible.clear();
        b.views.clear();
        b.votes.clear();
        b.seeds.clear();
        b.positions.resize(vertices * 3, 0.0);
        b.indices.resize(triangles * 3, 0);
        b.seeds.resize(triangles, u8::MAX);
        b.parts.clear();
        b.parts.resize(triangles, 0);
        b.positions.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_topology_indices() -> *mut u32 {
    BUFFERS.with_borrow_mut(|b| b.indices.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_topology_inspect() -> usize {
    BUFFERS.with_borrow_mut(|b| {
        b.output = inspect(&b.positions, &b.indices).unwrap_or_default();
        b.output.summary.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_topology_summary() -> *const u32 {
    BUFFERS.with_borrow(|b| b.output.summary.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_topology_membership() -> *const u32 {
    BUFFERS.with_borrow(|b| b.output.membership.as_ptr())
}

/// Build visibility from a selected set of triangles, in the shared bake pose.
#[unsafe(no_mangle)]
pub extern "C" fn hero_visibility(w: usize, h: usize, d: usize, scale: usize) -> usize {
    if [w, h, d].iter().any(|&n| !(1..=512).contains(&n)) || !(1..=8).contains(&scale) {
        return 0;
    }
    let dims = [w, h, d];
    let (_, _, pixels) = crate::bake::view_layout(dims, scale);
    if pixels > 8_388_608 {
        return 0;
    }
    BUFFERS.with_borrow_mut(|b| {
        let (points, _) = b.positions.as_chunks::<3>();
        let (faces, _) = b.indices.as_chunks::<3>();
        let Some(visible) = crate::bake::rasterize_view_ids(points, faces, dims, scale) else {
            return 0;
        };
        b.visible = visible;
        b.dims = dims;
        b.scale = scale;
        b.views.clear();
        b.views.resize(pixels, u8::MAX);
        pixels
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_visibility_ptr() -> *const u32 {
    BUFFERS.with_borrow(|b| b.visible.as_ptr())
}

/// Concatenated masks in right, left, top, front, rear order. Unknown pixels
/// use 255, allowing projection coverage and seed coverage to differ.
#[unsafe(no_mangle)]
pub extern "C" fn hero_masks_ptr() -> *mut u8 {
    BUFFERS.with_borrow_mut(|b| b.views.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_mask_votes() -> usize {
    BUFFERS.with_borrow_mut(|b| {
        let Buffers {
            positions,
            indices,
            visible,
            views,
            votes,
            dims,
            scale,
            ..
        } = b;
        let (points, _) = positions.as_chunks::<3>();
        let (faces, _) = indices.as_chunks::<3>();
        let (sizes, offsets, pixels) = crate::bake::view_layout(*dims, *scale);
        if pixels == 0
            || visible.len() != pixels
            || views.len() != pixels
            || indices.iter().any(|&i| i as usize >= points.len())
            || visible
                .iter()
                .any(|&i| i != u32::MAX && i as usize >= faces.len())
        {
            return 0;
        }
        const LAYERS: usize = 7;
        let normals: Vec<_> = faces
            .iter()
            .map(|&[a, b, c]| {
                let [p, q, r] = [points[a as usize], points[b as usize], points[c as usize]];
                let n = v_cross(v_sub(q, p), v_sub(r, p));
                let norm = v_dot(n, n).sqrt();
                n.map(|component| if norm > 0.0 { component / norm } else { 0.0 })
            })
            .collect();
        votes.clear();
        votes.resize(faces.len() * LAYERS, 0.0);
        let pixel_area = 1.0 / (*scale * *scale) as f32;
        // Resolve the vertical views before adding the top projection.
        for v in [0, 1, 3, 4, 2] {
            let (w, h) = sizes[v];
            let [axis, reverse] = [[2, 0], [2, 1], [1, 0], [0, 0], [0, 1]][v];
            let direction = if reverse == 1 { -1.0 } else { 1.0 };
            let range = offsets[v]..offsets[v] + w * h;
            for (&face, &layer) in visible[range.clone()].iter().zip(&views[range]) {
                if face != u32::MAX && usize::from(layer) < LAYERS && layer != 5 {
                    let id = face as usize;
                    let row = &mut votes[id * LAYERS..(id + 1) * LAYERS];
                    // A top silhouette can project bumper optics onto paint.
                    // Keep direct paint evidence when no vertical view sees a lamp.
                    if axis == 1 && layer == 4 && row[0] > 0.0 && row[4] == 0.0 {
                        continue;
                    }
                    let cosine = (direction * normals[id][axis]).max(0.0);
                    let grazing = if axis == 1 && matches!(layer, 2 | 4) {
                        cosine
                    } else {
                        1.0
                    };
                    row[usize::from(layer)] += pixel_area * cosine * grazing;
                }
            }
        }
        votes.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_mask_votes_ptr() -> *const f32 {
    BUFFERS.with_borrow(|b| b.votes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_seeds_ptr() -> *mut u8 {
    BUFFERS.with_borrow_mut(|b| b.seeds.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_parts_ptr() -> *mut u8 {
    BUFFERS.with_borrow_mut(|b| b.parts.as_mut_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_reduce(target: usize) -> usize {
    BUFFERS.with_borrow_mut(|b| {
        let (points, _) = b.positions.as_chunks::<3>();
        let (faces, _) = b.indices.as_chunks::<3>();
        if b.parts.len() != faces.len() {
            b.parts.resize(faces.len(), 0);
        }
        b.reduced =
            crate::hero_qem::reduce(points, faces, &b.seeds, &b.parts, target).unwrap_or_default();
        b.reduced.faces.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_reduced_vertices() -> usize {
    BUFFERS.with_borrow(|b| b.reduced.points.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_reduced_positions() -> *const [f32; 3] {
    BUFFERS.with_borrow(|b| b.reduced.points.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_reduced_indices() -> *const [u32; 3] {
    BUFFERS.with_borrow(|b| b.reduced.faces.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_reduced_labels() -> *const u8 {
    BUFFERS.with_borrow(|b| b.reduced.labels.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_reduced_parts() -> *const u8 {
    BUFFERS.with_borrow(|b| b.reduced.parts.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_source_build() -> usize {
    BUFFERS.with_borrow_mut(|b| {
        let (points, _) = b.positions.as_chunks::<3>();
        let (faces, _) = b.indices.as_chunks::<3>();
        b.source = crate::hero_surface::Surface::new(points, faces, &b.seeds);
        usize::from(b.source.is_some())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_query_room(count: usize) -> *mut [f32; 7] {
    if !(1..=4_000_000).contains(&count) {
        return std::ptr::null_mut();
    }
    BUFFERS.with_borrow_mut(|b| {
        b.queries.resize(count, [0.0; 7]);
        b.queries.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_query_surface(cos: f32) -> *const [f32; 5] {
    BUFFERS.with_borrow_mut(|b| {
        let Some(source) = &b.source else {
            return std::ptr::null();
        };
        b.matches = source.transfer(&b.queries, cos);
        b.matches.as_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn hero_quantize() -> *const f32 {
    BUFFERS.with_borrow_mut(|b| {
        let (points, _) = b.positions.as_chunks::<3>();
        let (faces, _) = b.indices.as_chunks::<3>();
        let Some(points) = crate::hero_qem::quantize(points, faces) else {
            return std::ptr::null();
        };
        b.positions = points.into_iter().flatten().collect();
        b.positions.as_ptr()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A closed octahedron (outward, counter-clockwise) of radius 10. With `split`, the top vertex is
    /// duplicated 0.0003 cells away and two sliver triangles close the gap, so the mesh is exactly
    /// closed and manifold but the weld (0.001 cells) folds the duplicate onto the original and
    /// collapses both slivers: the shape of the generated cars' four rejected faces (#1002).
    fn octahedron(split: bool) -> (Vec<f32>, Vec<u32>) {
        // 0 +X, 1 -X, 2 +Y (top), 3 -Y, 4 +Z, 5 -Z, 6 top duplicate.
        let mut verts: Vec<f32> = vec![
            10.0, 0.0, 0.0, -10.0, 0.0, 0.0, 0.0, 10.0, 0.0, 0.0, -10.0, 0.0, 0.0, 0.0, 10.0, 0.0, 0.0, -10.0,
        ];
        let top = if split { 6u32 } else { 2 };
        verts.extend_from_slice(&[0.0003, 10.0, 0.0]);
        let mut faces: Vec<u32> = vec![
            2, 4, 0, // top fan, side A
            2, 1, 4, //
            top, 5, 1, // side B
            top, 0, 5, //
            3, 0, 4, 3, 4, 1, 3, 1, 5, 3, 5, 0, // bottom fan
        ];
        if split {
            faces.extend_from_slice(&[2, 0, 6, 1, 2, 6]); // the slivers
        } else {
            verts.truncate(18);
        }
        (verts, faces)
    }

    #[test]
    fn largest_component_takes_a_closed_mesh() {
        let (verts, faces) = octahedron(false);
        let got = largest_component(&verts, &faces).expect("closed octahedron");
        assert_eq!((got.faces.len(), got.dropped_slivers, got.bad_edges), (24, 0, 0));
    }

    #[test]
    fn largest_component_drops_faces_the_weld_collapses() {
        let (verts, faces) = octahedron(true);
        assert_eq!(faces.len(), 30);
        let got = largest_component(&verts, &faces).expect("slivers must not reject the mesh");
        assert_eq!((got.dropped_slivers, got.faces.len(), got.bad_edges), (2, 24, 0), "the eight real faces survive");
    }

    #[test]
    fn largest_component_still_rejects_an_open_mesh() {
        let (verts, mut faces) = octahedron(false);
        faces.truncate(faces.len() - 3);
        assert!(largest_component(&verts, &faces).is_none());
    }

    /// A closed UV sphere of radius 50 with about 120,000 faces, counter-clockwise outward.
    fn sphere(stacks: usize, slices: usize) -> (Vec<f32>, Vec<u32>) {
        let mut verts = vec![0.0, 50.0, 0.0];
        for i in 1..stacks {
            let phi = std::f32::consts::PI * i as f32 / stacks as f32;
            for j in 0..slices {
                let theta = std::f32::consts::TAU * j as f32 / slices as f32;
                verts.extend_from_slice(&[50.0 * phi.sin() * theta.cos(), 50.0 * phi.cos(), 50.0 * phi.sin() * theta.sin()]);
            }
        }
        verts.extend_from_slice(&[0.0, -50.0, 0.0]);
        let (south, ring) = ((verts.len() / 3 - 1) as u32, |i: usize, j: usize| (1 + (i - 1) * slices + j % slices) as u32);
        let mut faces = Vec::new();
        for j in 0..slices {
            faces.extend_from_slice(&[0, ring(1, j + 1), ring(1, j)]);
            faces.extend_from_slice(&[south, ring(stacks - 1, j), ring(stacks - 1, j + 1)]);
        }
        for i in 1..stacks - 1 {
            for j in 0..slices {
                let (a, b, c, d) = (ring(i, j), ring(i, j + 1), ring(i + 1, j), ring(i + 1, j + 1));
                faces.extend_from_slice(&[a, b, c, b, d, c]);
            }
        }
        (verts, faces)
    }

    #[test]
    fn largest_component_tolerates_a_pinch_in_a_big_mesh_and_counts_it() {
        let (mut verts, mut faces) = sphere(200, 300);
        assert!(faces.len() / 3 > 100_000);
        // A flap of two faces, one on each side, glued to one edge: that edge now has four faces (what the weld
        // made of the generated cars' slivers, #1002).
        let (a, b) = (faces[0], faces[1]);
        let x = (verts.len() / 3) as u32;
        verts.extend_from_slice(&[0.0, 60.0, 5.0]);
        faces.extend_from_slice(&[a, b, x, b, a, x]);
        let got = largest_component(&verts, &faces).expect("one pinch in 180,000 edges is tolerated");
        assert_eq!((got.bad_edges, got.dropped_slivers), (1, 0));
        assert_eq!(got.faces.len(), faces.len());
        // The same mesh with a hole cut in it is rejected: the border of a hole is many bad edges.
        let mut holed = faces.clone();
        holed.drain(3 * 30_000..3 * 30_400);
        assert!(largest_component(&verts, &holed).is_none(), "a 400-face hole is a real hole");
    }
}
