"""The five Marconi blades and the Marconi 3 deck signature, drawn in mm."""
from collections import defaultdict

import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import tessellate_polygon

from surfaces import unit


def crest():
    # The open slots are part of the marque. Leave air between the blades.
    blades = [
        [(15,192), (121,63), (142,111), (118,141), (109,119), (50,192)],
        [(58,192), (107,132), (111,141), (70,192)],
        [(87,192), (191,63), (200,87), (116,192)],
        [(125,192), (202,95), (207,105), (137,192)],
        [(182,144), (209,111), (240,192), (200,192)],
    ]
    return [[(np.array(blade)-127.5) * [.526, .544]] for blade in blades]


def signature(level):
    """Extended capitals, short crossbars, square terminals and a raised 3."""
    steps = [7, 4, 2, 1][level]

    def arc(x, y, r, start, end):
        a = np.linspace(start, end, steps+1) * (np.pi/2)
        return list(zip(x + r*np.cos(a), y + r*np.sin(a)))

    def oval(inset):
        r = 11.8 - inset
        return (arc(11.8, 11.4, r, 2, 3) + arc(30.2, 11.4, r, 3, 4)
                + arc(30.2, 16.6, r, 0, 1) + arc(11.8, 16.6, r, 1, 2))

    m = [[(0,28), (0,0), (4.7,0), (22,20), (39.3,0), (44,0), (44,28),
          (40,28), (40,5.2), (22,26.1), (4,5.2), (4,28)]]
    a = [[(0,28), (18.5,0), (23.5,0), (42,28), (37.1,28), (32.8,21.35),
          (9.2,21.35), (4.9,28)], [(11.5,17.85), (21,3.5), (30.5,17.85)]]
    r = [[(0,28), (0,0)] + arc(30,8.4,8.4,3,4) + arc(30,9.6,8.4,0,1)
         + [(27.75,18), (39.1,28), (33.1,28), (21.9,18), (4.1,18), (4.1,28)],
         [(4.1,3.65)] + arc(29.6,8.4,4.75,3,4) + arc(29.6,9.6,4.75,0,1) + [(4.1,14.35)]]
    c = [[(38.4,-.4)] + arc(11.8,11.4,11.8,3,2) + arc(11.8,16.6,11.8,2,1)
         + [(36.1,28.4), (38.4,24.6)] + arc(11.8,16.6,8,1,2) + arc(11.8,11.4,8,2,3)
         + [(36.1,3.4)]]
    o = [oval(0), oval(3.9)]
    n = [[(0,28), (0,0), (4.2,0), (36,22.8), (36,0), (40,0), (40,28),
          (35.8,28), (4,5.2), (4,28)]]
    i = [[(0,0), (4.2,0), (4.2,28), (0,28)]]
    # Keep a little more weight in the exponent so it survives the rear view.
    waist = 2*np.arcsin(6.1/7.9)/np.pi
    three = [[(0,4.6), (2.9,0)] + arc(23.2,7.9,7.9,3,4)
             + arc(23.2,7.9,7.9,0,waist)[1:]
             + arc(23.2,20.1,7.9,-waist,0)[1:] + arc(23.2,20.1,7.9,0,1)[1:]
             + [(0,28), (2.9,23.4)] + arc(23.1,19.9,3.5,1,0) + arc(23.1,19.9,3.5,0,-1)[1:]
             + [(6.8,16.4), (9.6,11.9)] + arc(22.7,8.25,3.65,1,0) + arc(22.7,8.25,3.65,0,-1)[1:]]
    layout = [(m,0), (a,76), (r,151), (c,221), (o,289), (n,363), (i,436)]
    letters = [[np.array(loop) + [x-237, -14] for loop in letter] for letter, x in layout]
    letters.append([np.array(three[0]) * .82 + [212, -30]])
    return letters


def boundary(points, outside):
    a, b = points.T
    if (a @ np.roll(b, -1) > b @ np.roll(a, -1)) != outside:
        points = points[::-1]
    tangents = unit(np.roll(points, -1, axis=0) - points)
    normal = tangents[:, [1, 0]] * [1, -1]
    bisector = unit(normal + np.roll(normal, 1, axis=0))
    return points, bisector / (bisector*normal).sum(axis=1, keepdims=True)


def marks(paint, faces, level, hood):
    """Seat each die in this level's paint. The reveal penetrates the panel."""
    if hood:
        drawing = crest()
        centre, right, down = [2.098, 0, 1.1], [0, 1, 0], [1, 0, 0]
    else:
        drawing = signature(level)
        centre, right, down = [-2.5, 0, .946], [0, -1, 0], [0, 0, -1]
    axis = np.cross(down, right)
    bvh = BVHTree.FromPolygons(paint, faces, all_triangles=True)

    def project(uv, height):
        origins = centre + .001*(uv @ np.array([right, down]))
        hits = [bvh.ray_cast(at, -axis)[0] for at in origins]
        if None in hits:
            raise ValueError('Badge outside painted panel')
        return np.asarray(hits) + (height*.001)*axis

    pieces = defaultdict(list)
    for glyph, letter in enumerate(drawing):
        rings = [boundary(ring, i == 0) for i, ring in enumerate(letter)]
        # Blender's constrained fill includes the counters of A, R and O.
        loops = [[Vector((x, y, 0)) for x, y in contour] for contour, _ in rings]
        f = np.array(tessellate_polygon(loops))
        uv = np.vstack([contour for contour, _ in rings])
        if hood and level < 2:
            for _ in range(2-level):
                ab, bc, ca = np.arange(f.size).reshape(-1, 3).T + len(uv)
                a, b, c = f.T
                uv = np.vstack([uv, ((uv[f]+uv[f[:, [1, 2, 0]]])/2).reshape(-1, 2)])
                f = np.hstack([[a, ab, ca], [ab, b, bc], [bc, c, ca], [ab, bc, ca]]).T
        pos = project(uv, [3.55, 3.6, 3.85, 4.6, 5][level])
        a, b, c = pos[f].transpose(1, 0, 2)
        fn = np.cross(b-a, c-a)
        back = fn @ axis < 0
        f[back] = f[back, ::-1]
        fn[back] *= -1
        # The top of each letter is milled as one face. Only the open crest
        # has strokes long enough to require a crown.
        n = np.broadcast_to(unit(fn.sum(0)), pos.shape)
        if hood:
            n = unit(np.cross(project(uv+[0,.8], 0)-project(uv-[0,.8], 0),
                              project(uv+[.8,0], 0)-project(uv-[.8,0], 0)))
        pieces['Satin'].append((pos, n, f))
        if level >= 2:
            continue
        for contour, direction in rings:
            if not hood and glyph == 7:
                direction *= .54
            if hood:
                for _ in range(2-level):
                    def bisect(a):
                        return np.stack((a, (a+np.roll(a, -1, axis=0))/2), axis=1).reshape(-1, 2)
                    contour, direction = bisect(contour), bisect(direction)
            i = np.arange(len(contour))
            j = (i+1) % len(i)
            upper = project(contour, 3.55 if level == 0 else 3.6)
            profile = ([(.46, 3.22, 'Chamfer'), (.62, 2.77, 'Chamfer'), (.62, .88, 'Recess'),
                        (.78, -.9, 'Recess')] if level == 0 else [(.6, 2.9, 'Satin'), (.71, -.8, 'Recess')])
            for width, depth, finish in profile:
                lower = project(contour + width*direction, depth)
                quads = np.stack([upper, upper[j], lower[j], lower], axis=1)
                normals = unit(np.cross(upper[j]-upper, lower-upper))
                qf = (4*i[:, None] + [0, 1, 2, 0, 2, 3]).reshape(-1, 3)
                pieces[finish].append((quads.reshape(-1, 3), np.repeat(normals, 4, 0), qf))
                upper = lower
    for finish, parts in pieces.items():
        pos, normals, indices = zip(*parts)
        offsets = np.cumsum([0]+[len(p) for p in pos[:-1]])
        yield finish, np.vstack(pos), np.vstack(normals), np.vstack([f+base for f, base in zip(indices, offsets)])


# Linear base colour, metallic fraction, perceptual roughness.
finishes = {
    'Satin': ([.755, .788, .81], .70, .285),
    'Chamfer': ([.88, .90, .92], .94, .115),
    'Recess': ([.056, .061, .069], .73, .27),
}
