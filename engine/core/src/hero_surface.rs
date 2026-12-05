//! Closest-point transfer on a labelled source surface.
use crate::bake::{closest_point_on_triangle, v_cross, v_dot, v_sub};

type Point = [f32; 3];

#[derive(Clone, Copy)]
struct Bounds {
    min: Point,
    max: Point,
}

impl Bounds {
    fn of(points: [Point; 3]) -> Self {
        Self {
            min: std::array::from_fn(|i| points[0][i].min(points[1][i]).min(points[2][i])),
            max: std::array::from_fn(|i| points[0][i].max(points[1][i]).max(points[2][i])),
        }
    }

    fn distance_squared(self, p: Point) -> f32 {
        (0..3)
            .map(|i| {
                (self.min[i] - p[i])
                    .max(p[i] - self.max[i])
                    .max(0.0)
                    .powi(2)
            })
            .sum()
    }
}

struct Triangle {
    id: usize,
    label: u8,
    points: [Point; 3],
    normal: Point,
    bounds: Bounds,
}

enum Branch {
    Leaves(std::ops::Range<usize>),
    Split([usize; 2]),
}

struct Node {
    bounds: Bounds,
    branch: Branch,
    labels: u8,
}

fn partition(triangles: &mut [Triangle], offset: usize, nodes: &mut Vec<Node>) -> usize {
    let mut bounds = triangles[0].bounds;
    let mut labels = 0;
    for triangle in triangles.iter() {
        labels |= 1 << triangle.label;
        for i in 0..3 {
            bounds.min[i] = bounds.min[i].min(triangle.bounds.min[i]);
            bounds.max[i] = bounds.max[i].max(triangle.bounds.max[i]);
        }
    }
    let branch = if triangles.len() <= 8 {
        Branch::Leaves(offset..offset + triangles.len())
    } else {
        let extent = v_sub(bounds.max, bounds.min);
        let axis = (0..3)
            .max_by(|&i, &j| extent[i].total_cmp(&extent[j]))
            .unwrap_or(0);
        let middle = triangles.len() / 2;
        triangles.select_nth_unstable_by(middle, |a, b| {
            let center = |t: &Triangle| t.bounds.max[axis] + t.bounds.min[axis];
            center(a).total_cmp(&center(b)).then(a.id.cmp(&b.id))
        });
        let (left, right) = triangles.split_at_mut(middle);
        Branch::Split([
            partition(left, offset, nodes),
            partition(right, offset + middle, nodes),
        ])
    };
    let id = nodes.len();
    nodes.push(Node {
        bounds,
        branch,
        labels,
    });
    id
}

pub(crate) struct Surface {
    triangles: Vec<Triangle>,
    nodes: Vec<Node>,
    root: usize,
}

struct Hit {
    id: usize,
    bary: Point,
    distance_squared: f32,
}

impl Surface {
    pub(crate) fn new(points: &[Point], faces: &[[u32; 3]], labels: &[u8]) -> Option<Self> {
        if faces.len() != labels.len() || faces.is_empty() {
            return None;
        }
        let mut triangles = Vec::with_capacity(faces.len());
        for (id, (&[a, b, c], &label)) in faces.iter().zip(labels).enumerate() {
            let points = [
                *points.get(a as usize)?,
                *points.get(b as usize)?,
                *points.get(c as usize)?,
            ];
            if label > 6 || points.iter().flatten().any(|x| !x.is_finite()) {
                return None;
            }
            let n = v_cross(v_sub(points[1], points[0]), v_sub(points[2], points[0]));
            let len = v_dot(n, n).sqrt();
            if !(len > 0.0 && len.is_finite()) {
                return None;
            }
            triangles.push(Triangle {
                id,
                label,
                points,
                normal: n.map(|x| x / len),
                bounds: Bounds::of(points),
            });
        }
        let mut nodes = Vec::with_capacity(faces.len() / 4);
        let root = partition(&mut triangles, 0, &mut nodes);
        Some(Self {
            triangles,
            nodes,
            root,
        })
    }

    fn search(&self, node: usize, p: Point, normal: Point, label: u8, cos: f32, hit: &mut Hit) {
        let node = &self.nodes[node];
        if node.labels & (1 << label) == 0 || node.bounds.distance_squared(p) > hit.distance_squared
        {
            return;
        }
        match &node.branch {
            Branch::Leaves(range) => {
                for t in &self.triangles[range.clone()] {
                    if t.label != label || v_dot(t.normal, normal) < cos {
                        continue;
                    }
                    let [a, b, c] = t.points;
                    let (closest, bary) = closest_point_on_triangle(p, a, b, c);
                    let d = v_sub(closest, p);
                    let distance_squared = v_dot(d, d);
                    if distance_squared < hit.distance_squared
                        || (distance_squared == hit.distance_squared && t.id < hit.id)
                    {
                        *hit = Hit {
                            id: t.id,
                            bary,
                            distance_squared,
                        };
                    }
                }
            }
            Branch::Split([a, b]) => {
                let delta = |i: usize| self.nodes[i].bounds.distance_squared(p);
                let [a, b] = if delta(*a) <= delta(*b) {
                    [*a, *b]
                } else {
                    [*b, *a]
                };
                self.search(a, p, normal, label, cos, hit);
                self.search(b, p, normal, label, cos, hit);
            }
        }
    }

    pub(crate) fn transfer(&self, queries: &[[f32; 7]], cos: f32) -> Vec<[f32; 5]> {
        queries
            .iter()
            .map(|&[x, y, z, nx, ny, nz, label]| {
                if ![x, y, z, nx, ny, nz, label].iter().all(|n| n.is_finite())
                    || !(0.0..=6.0).contains(&label)
                    || label.fract() != 0.0
                {
                    return [-1.0, 0.0, 0.0, 0.0, f32::INFINITY];
                }
                let p = [x, y, z];
                let normal = [nx, ny, nz];
                let label = label as u8;
                let mut hit = Hit {
                    id: usize::MAX,
                    bary: [0.0; 3],
                    distance_squared: f32::INFINITY,
                };
                // Prefer the smooth fan at a crease or where two sheets are close.
                // Give nearby compatible facets precedence, then fall back to the
                // actual nearest labelled source when none are close enough.
                if cos > -1.0 {
                    hit.distance_squared = 1.0;
                    self.search(self.root, p, normal, label, cos, &mut hit);
                }
                if hit.id == usize::MAX {
                    hit.distance_squared = f32::INFINITY;
                    self.search(self.root, p, normal, label, -2.0, &mut hit);
                }
                let [u, v, w] = hit.bary;
                [
                    if hit.id == usize::MAX {
                        -1.0
                    } else {
                        hit.id as f32
                    },
                    u,
                    v,
                    w,
                    hit.distance_squared.sqrt(),
                ]
            })
            .collect()
    }
}
