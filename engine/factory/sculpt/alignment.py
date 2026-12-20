"""Fit a centred perspective camera and compare a sculpt to a private reference."""

from pathlib import Path

import bmesh
import bpy
import numpy as np
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

SENSOR_MM = 36


def _fit(xyz, uv, size):
    # Translate the origin to the landmark centroid. Divide all projection
    # coefficients by its depth, so the denominator is 1 + X @ c.
    origin = xyz.mean(axis=0)
    x = xyz - origin
    target = (uv - size / 2) / size[0]
    affine = np.kron(np.eye(2), np.column_stack((x, np.ones(len(x)))))
    rhs = target.T.ravel()
    design = np.column_stack((affine, -rhs[:, None] * np.tile(x, (2, 1))))
    coeff, _, rank, _ = np.linalg.lstsq(design, rhs, rcond=1e-8)
    if rank < 11 or np.linalg.matrix_rank(target - target.mean(axis=0)) < 2:
        raise ValueError("Ambiguous camera. Spread landmarks across the image and in depth.")

    # The first two projection rows must have equal scale and perpendicular
    # directions. Start with the nearest orthonormal pair, then fit all seven
    # physical parameters by minimising reprojection error.
    rows = coeff[:8].reshape(2, 4)
    u, scales, vt = np.linalg.svd(rows[:, :3], full_matrices=False)
    axes = u @ vt
    initial = np.vstack((axes, np.cross(*axes)))
    # p = rotation correction, projected centroid (u,v), scale, inverse depth.
    p = np.r_[np.zeros(3), rows[:, 3], scales.mean(), coeff[8:] @ initial[2]]

    def project(params):
        # Cayley rotation around the initial pose keeps the axes orthonormal.
        a, b, c = params[:3]
        skew = np.array([[0, -c, b], [c, 0, -a], [-b, a, 0]])
        rotation = np.linalg.solve(np.eye(3) - skew, (np.eye(3) + skew) @ initial)
        local = x @ rotation.T
        depth = 1 + local[:, 2:] * params[6]
        if np.any(depth <= 0):
            raise ValueError("Landmarks must all lie in front of the camera.")
        return (local[:, :2] * params[5] + params[3:5]) / depth, rotation

    for _ in range(15):
        predicted, _ = project(p)
        residual = target - predicted
        if np.linalg.norm(residual) < 1e-10:
            break
        jac = np.column_stack([(project(p + step)[0] - predicted).ravel() / 1e-6
                               for step in np.eye(7) * 1e-6])
        # Huber loss at one pixel limits a misplaced click's leverage.
        # Keep every point in the fit and report its full error afterwards.
        lengths = np.linalg.norm(residual, axis=1) * size[0]
        weight = np.repeat(1 / np.sqrt(np.maximum(lengths, 1)), 2)
        delta = np.linalg.lstsq(jac * weight[:, None], residual.ravel() * weight, rcond=None)[0]
        if np.linalg.norm(delta) < 1e-9:
            break
        p += delta

    _, rotation = project(p)
    scale, inverse_depth = p[5:]
    if inverse_depth <= 1e-6 or SENSOR_MM * scale / inverse_depth < 1:
        raise ValueError("No forward perspective fit. Check for a flat view or mirrored points.")
    # Image axes are right, down, forward. Blender cameras look along local -Z.
    world = np.eye(4)
    world[:3, :3] = rotation.T @ np.diag([1, -1, -1])
    world[:3, 3] = origin - rotation.T @ np.r_[p[3:5] / scale, 1 / inverse_depth]
    return Matrix(world), SENSOR_MM * scale / inverse_depth


def _renderable(collection):
    if not collection.hide_render:
        yield from collection.objects
        for child in collection.children:
            yield from _renderable(child)


def _silhouette(names, camera, width, height):
    graph = bpy.context.evaluated_depsgraph_get()
    objects = bpy.context.scene.objects
    if names is None:
        renderable = set(_renderable(bpy.context.scene.collection))
        names = [o.name for o in bpy.context.visible_objects
                 if o.type == 'MESH' and not o.hide_render and o in renderable]
    if not isinstance(names, list) or not names or not all(isinstance(n, str) for n in names):
        raise ValueError("Select at least one mesh by name for the silhouette.")
    # Join temporary, evaluated geometry in camera space. No render settings,
    # materials, objects or modifiers in the artist's scene are changed.
    view = camera.matrix_world.inverted()
    combined = bmesh.new()
    try:
        for name in names:
            obj = objects.get(name)
            if obj is None or obj.type != 'MESH':
                raise ValueError(f"Unknown mesh {name!r}.")
            evaluated = obj.evaluated_get(graph)
            mesh = evaluated.to_mesh()
            try:
                mesh.transform(view @ evaluated.matrix_world)
                combined.from_mesh(mesh)
            finally:
                evaluated.to_mesh_clear()
        tree = BVHTree.FromBMesh(combined)
    finally:
        combined.free()

    focal = width * camera.data.lens / camera.data.sensor_width
    near, far = camera.data.clip_start, camera.data.clip_end

    def hit(x, y):
        start = (x * near / focal, y * near / focal, -near)
        point = tree.ray_cast(start, (x, y, -focal))[0]
        return point is not None and -point.z <= far

    xs = [i + 0.5 - width / 2 for i in range(width)]
    ys = [height / 2 - j - 0.5 for j in range(height)]
    hits = (hit(x, y) for y in ys for x in xs)
    mask = np.fromiter(hits, bool, count=width * height).reshape(height, width)
    # Mark transitions only. A crop at the frame edge is not a body contour.
    edge = np.zeros_like(mask)
    edge[1:] |= mask[1:] != mask[:-1]
    edge[:-1] |= mask[1:] != mask[:-1]
    edge[:, 1:] |= mask[:, 1:] != mask[:, :-1]
    edge[:, :-1] |= mask[:, 1:] != mask[:, :-1]
    if not edge.any():
        raise ValueError("No mesh outline visible in the fitted camera.")
    return mask, edge


def run(config, out):
    """Return JSON-ready measurements. Invalid input raises ValueError."""
    if any(out.iterdir()):
        raise ValueError("Use a fresh, empty output directory.")
    landmarks = config.get("landmarks", [])
    if not isinstance(landmarks, list) or len(landmarks) < 6:
        raise ValueError("Supply at least six noncoplanar landmarks.")
    try:
        reference = Path(config["reference"]).resolve(strict=True)
        xyz = np.array([point["xyz"] for point in landmarks], dtype=float)
        uv = np.array([point["uv"] for point in landmarks], dtype=float)
        profile = np.array(config.get("profile", []), dtype=float)
        limit = float(config.get("max_error_px", 3))
    except (KeyError, TypeError, OSError) as exc:
        raise ValueError(f"Invalid alignment options ({exc}).") from exc
    if xyz.shape != (len(landmarks), 3) or not np.isfinite(xyz).all():
        raise ValueError("Each landmark needs a finite xyz triple in metres.")
    if len(np.unique(xyz, axis=0)) != len(xyz):
        raise ValueError("Mark each 3D point only once.")
    if not np.isfinite(limit) or limit < 0:
        raise ValueError("max_error_px must be finite and nonnegative.")

    image = bpy.data.images.load(str(reference), check_existing=False)
    scene = bpy.data.scenes.new("Alignment")
    data = bpy.data.cameras.new("Aligned")
    camera = bpy.data.objects.new("Aligned", data)
    try:
        size = np.array(image.size)
        width, height = map(int, size)
        for pixels in (uv, profile):
            if pixels.shape == (0,):
                continue
            if pixels.ndim != 2 or pixels.shape[1] != 2 or not ((pixels >= 0) & (pixels < size)).all():
                raise ValueError("Use [u, v] pixels inside the reference, measured from top left.")
        scene.collection.objects.link(camera)
        scene.camera = camera
        scene.render.resolution_x, scene.render.resolution_y = width, height
        scene.render.resolution_percentage = 100
        data.sensor_fit, data.sensor_width = 'HORIZONTAL', SENSOR_MM
        camera.matrix_world, data.lens = _fit(xyz, uv, size)
        scene.view_layers[0].update()
        mask, edge = _silhouette(config.get("objects"), camera, width, height)
        contour = np.argwhere(mask & edge)[:, ::-1] + 0.5
        issues = []

        def measure(name, point, projected):
            error = float(np.linalg.norm(point - projected))
            if error > limit:
                issues.append(f"{name} misses by {error:.2f} px (limit {limit:g} px).")
            return dict(name=name, uv=point.tolist(), projected=projected.tolist(), error_px=error)

        fits = []
        for i, point in enumerate(xyz):
            x, y, z = world_to_camera_view(scene, camera, Vector(point))
            if not data.clip_start <= z <= data.clip_end:
                raise ValueError("A landmark falls outside the camera's clipping range.")
            name = landmarks[i].get("name", f"Landmark {i + 1}")
            fits.append(measure(name, uv[i], size * [x, 1 - y]))
        samples = []
        for i, point in enumerate(profile):
            nearest = np.argmin(np.linalg.norm(contour - point, axis=1))
            samples.append(measure(f"Profile {i + 1}", point, contour[nearest]))

        rgba = np.empty((height, width, 4), np.float32)
        image.pixels.foreach_get(rgba.ravel())
        rgba[::-1][edge & mask] = [0, 1, 1, 1]
        rgba[::-1][edge & ~mask] = [0, 0, 0, 1]
        image.pixels.foreach_set(rgba.ravel())
        image.file_format = 'PNG'
        image.save(filepath=str(out / "overlay.png"))
        bpy.data.libraries.write(str(out / "camera.blend"), {scene})
        return dict(issues=issues, landmarks=fits, profile=samples, lens_mm=data.lens,
                    size=size.tolist(), camera="camera.blend", overlay="overlay.png")
    finally:
        bpy.data.objects.remove(camera, do_unlink=True)
        bpy.data.cameras.remove(data)
        bpy.data.scenes.remove(scene)
        bpy.data.images.remove(image)
