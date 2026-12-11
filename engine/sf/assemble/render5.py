# Studio renders of a car GLB for judging beside another (#960): strip-light podium and clear coat from ../gameweight2/render.py,
# panes dark tinted glossy ~25% see-through, default wheels as plain dark cylinders from a wheel record, car filling the frame.
#   CAR_MM=<len> nice blender -b -P render5.py -- <car.glb> <wheels.json> <wells.json> <out dir> <tag> [panes.json for crop targets]
# Views: side (left), front34, rear34, front, rear; crops: screen, quarter, wheel (husk8; aimed at car-relative points).
import bpy, sys, math, os, json, time
from mathutils import Vector
glb, whp, wellp, out, tag = sys.argv[sys.argv.index('--') + 1:][:5]
os.makedirs(out, exist_ok=True); CAR_MM = float(os.environ['CAR_MM']); SAMPLES = int(os.environ.get('SAMPLES', '24'))
bpy.ops.wm.read_factory_settings(use_empty=True); bpy.ops.import_scene.gltf(filepath=glb)
meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
body = [o for o in meshes if not o.name.startswith('pane')]
lo = Vector((1e9,) * 3); hi = Vector((-1e9,) * 3)
for o in body:
    for v in o.data.vertices:
        p = o.matrix_world @ v.co; lo = Vector(map(min, lo, p)); hi = Vector(map(max, hi, p))
MM = CAR_MM / (hi.x - lo.x); wl = json.load(open(wellp)); fs = 1 if wl['front_is'] == 'x>0' else -1
gxc, gzc, gymin = (lo.x + hi.x) / 2, -(lo.y + hi.y) / 2, lo.z
def at(xmm, ymm, zmm): return Vector((gxc + xmm / MM, -(gzc + zmm / MM), gymin + ymm / MM))  # wells frame (mm) -> Blender
def mat(name, col, rough, coat=0.0, alpha=1.0, emit=None):
    m = bpy.data.materials.new(name); m.use_nodes = True; b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = col; b.inputs['Roughness'].default_value = rough; b.inputs['Coat Weight'].default_value = coat
    b.inputs['Coat Roughness'].default_value = 0.04; b.inputs['Alpha'].default_value = alpha
    if emit: b.inputs['Emission Color'].default_value = (1, 1, 1, 1); b.inputs['Emission Strength'].default_value = emit
    return m
for o in body:  # textured parts: no metal, clear coat on the paint, cabin plain
    for s in o.material_slots:
        nt = s.material.node_tree; b = next(n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED')
        is_cab = o.name.startswith('cabin')
        # A part with a material map (the brand badge, #1373; matmap.py) keeps its metallic and roughness texels, as the game reads them;
        # without one every texel is the game's fallback (rough 0.35, metal 0).
        if not (b.inputs['Metallic'].is_linked and b.inputs['Roughness'].is_linked):
            for k in ('Metallic', 'Roughness'):
                for l in list(b.inputs[k].links): nt.links.remove(l)
            b.inputs['Metallic'].default_value = 0.0
            b.inputs['Roughness'].default_value = 0.6 if is_cab else 0.35
        b.inputs['Coat Weight'].default_value = 0.0 if is_cab else 1.0
        b.inputs['Coat Roughness'].default_value = 0.04
        # The coat reads the normal map too, as the game's coat does (oracle-glb.ts: every layer reads one normal). Blender's glTF
        # import links the map to Normal only, so the coat used to shade the low mesh's vertex normals alone and drew their
        # triangle-sized kinks as jagged white streaks the game car does not have (#976).
        if b.inputs['Normal'].is_linked: nt.links.new(b.inputs['Normal'].links[0].from_socket, b.inputs['Coat Normal'])
glass = mat('glass', (0.015, 0.018, 0.022, 1), 0.03, coat=0.0, alpha=0.75)
for o in meshes:
    if o.name.startswith('pane'): o.data.materials.clear(); o.data.materials.append(glass)
tyre = mat('tyre', (0.02, 0.02, 0.022, 1), 0.7); tyre_bottom = 1e9
wh = json.load(open(whp))
for key, w in wh['wheels'].items():
    R = w['radius_mm']['default']; Wd = w['width_mm']['default']; cx, cy = w['arch_centre_mm']; side = 1 if key.endswith('right') else -1
    zc = fs * side * (w['default_outer_face_outboard_mm'] - Wd / 2)
    bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=R / MM, depth=Wd / MM, location=at(cx, w.get('default_centre_y_mm', cy), zc), rotation=(math.pi / 2, 0, 0))
    o = bpy.context.object; o.data.materials.append(tyre); bpy.ops.object.shade_smooth_by_angle(angle=math.radians(30))
    tyre_bottom = min(tyre_bottom, (at(0, w.get('default_centre_y_mm', cy), 0).z - R / MM))
floor_z = min(tyre_bottom, lo.z)
sc = bpy.context.scene; sc.render.engine = 'CYCLES'; sc.cycles.device = 'CPU'; sc.cycles.samples = SAMPLES; sc.cycles.use_denoising = True
sc.render.threads_mode = 'FIXED'; sc.render.threads = 32; sc.view_settings.view_transform = 'Standard'
world = bpy.data.worlds.new('w'); sc.world = world; world.use_nodes = True; world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.05, 0.05, 0.055, 1)
size = hi - lo; mid = (lo + hi) / 2; L = size.x; W = size.y; Hh = hi.z - floor_z
bpy.ops.mesh.primitive_plane_add(size=L * 30, location=(mid.x, mid.y, floor_z)); bpy.context.object.data.materials.append(mat('floor', (0.03, 0.03, 0.033, 1), 0.15))
tube = mat('tube', (0.01, 0.01, 0.01, 1), 0.5, emit=28)
along, across = Vector((1, 0, 0)), Vector((0, 1, 0))
def strip(centre, direction, length, width=0.035):
    bpy.ops.mesh.primitive_cube_add(size=1, location=centre); o = bpy.context.object
    o.scale = (length if abs(direction.x) > 0.5 else width * L, length if abs(direction.y) > 0.5 else width * L, width * L * 0.5); o.data.materials.append(tube)
for s in (-1, 1):
    strip(mid + across * (s * L * 0.75) + Vector((0, 0, Hh * 1.5)), along, L * 2.2)
    strip(mid + along * (s * L * 0.95) + Vector((0, 0, Hh * 1.9)), across, L * 1.6)
strip(Vector((mid.x, mid.y, hi.z + Hh * 1.6)), along, L * 1.8)
cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); sc.collection.objects.link(cam); sc.camera = cam
# Blender: +x is glTF +x, front is +x when fs = 1; the car's left (wells z<0 with fs=1) is glTF -z = Blender +y
left = Vector((0, fs * 1.0, 0)); fwd = Vector((fs * 1.0, 0, 0))
def look(target, direction, dist, lens):
    cam.data.lens = lens; cam.location = target + direction.normalized() * dist
    cam.rotation_euler = (target - cam.location).to_track_quat('-Z', 'Y').to_euler()
ctr = Vector((mid.x, mid.y, floor_z + Hh * 0.5))
views = {'side': lambda: look(ctr, left + Vector((0, 0, 0.08)), L * 1.55, 50),
         'front34': lambda: look(ctr, fwd * 0.8 + left * 0.6 + Vector((0, 0, 0.28)), L * 1.6, 50),
         'rear34': lambda: look(ctr, -fwd * 0.8 + left * 0.6 + Vector((0, 0, 0.28)), L * 1.6, 50),
         'front': lambda: look(ctr, fwd + Vector((0, 0, 0.12)), L * 1.45, 50),
         'rear': lambda: look(ctr, -fwd + Vector((0, 0, 0.12)), L * 1.45, 50),
         # husk10: low rear three-quarter, eye below the roof, looking up under the spoiler
         'rearlow': lambda: look(Vector((mid.x - fs * L * 0.35, mid.y, floor_z + Hh * 0.78)), -fwd * 0.8 + left * 0.55 + Vector((0, 0, -0.12)), L * 0.95, 50)}
# crop targets in wells-frame mm (car-relative; same rule for every car): front door window rim (lower front corner region),
# windscreen base (centre), front door + wing (lower door, ahead of it the wing)
def wmm(x, y, z): return at(fs * x, y, fs * z)
HZ = (hi.z - lo.z) * MM
# husk8 crops (car-relative aim points, same for every car): windscreen from the front three-quarter, the left rear quarter
# window from the side, the front-left wheel in its arch from the side (matches the reference view's crop).
wl_w = wl['wheels']; fk = [k for k in wl_w if k.startswith('front') and k.endswith('left')][0]; fx = wl_w[fk]['arch_centre_x_mm']
rk = [k for k in wl_w if k.startswith('rear') and k.endswith('left')][0]; rx = wl_w[rk]['arch_centre_x_mm']
crops = {'reartop': lambda: look(wmm(-0.44 * CAR_MM, 0.90 * HZ, -0.12 * W * MM), -fwd * 0.85 + left * 0.45 + Vector((0, 0, -0.10)), L * 0.30, 50),
         'screenbase': lambda: look(wmm(0.16 * CAR_MM, 0.66 * HZ, -0.1 * W * MM), fwd * 0.8 + left * 0.6 + Vector((0, 0, 0.45)), L * 0.30, 50),
         'screen': lambda: look(wmm(0.10 * CAR_MM, 0.80 * HZ, 0), fwd * 0.8 + left * 0.6 + Vector((0, 0, 0.45)), L * 0.42, 50),
         'quarter': lambda: look(wmm(-0.27 * CAR_MM, 0.78 * HZ, -0.5 * W * MM * 0.8), left - fwd * 0.15 + Vector((0, 0, 0.12)), L * 0.26, 50),
         'wheel': lambda: wheel_ortho(fk),
         'wheelrear': lambda: wheel_ortho(rk),
         # husk10b detail crops (#976): front door handle, the front arch trim over the tyre, a door panel under the thin tubes
         'handle': lambda: look(wmm(0.02 * CAR_MM, 0.53 * HZ, -0.5 * W * MM), left + fwd * 0.2 + Vector((0, 0, 0.1)), L * 0.12, 50),
         'trim': lambda: look(at(fx, 0.40 * HZ, fs * -0.5 * W * MM), left + fwd * 0.15 + Vector((0, 0, 0.1)), L * 0.17, 50),
         'panel': lambda: look(wmm(-0.08 * CAR_MM, 0.42 * HZ, -0.5 * W * MM), left - fwd * 0.1 + Vector((0, 0, 0.12)), L * 0.2, 50)}
# husk10b: wheel crops framed like beside10.py's reference crop: orthographic from the left, 5.2 x 3.9 default tyre radii,
# centred 0.2 R above the hub (axle x = arch_centre_mm[0], hub = default_centre_y_mm), so tyre and arch compare at one scale.
def wheel_ortho(k):
    w = wh['wheels'][k]; R = w['radius_mm']['default']; tgt = at(w['arch_centre_mm'][0], w['default_centre_y_mm'] + 0.2 * R, fs * -0.5 * W * MM)
    cam.data.type = 'ORTHO'; cam.data.ortho_scale = 5.2 * R / MM; cam.location = tgt + left * L * 2
    cam.rotation_euler = (tgt - cam.location).to_track_quat('-Z', 'Y').to_euler()
_look = look
def look(*a):
    cam.data.type = 'PERSP'; _look(*a)
SEL = os.environ.get('VIEWS', 'side,front34,rear34,front,rear,rearlow,reartop,screenbase,screen,quarter,wheel,wheelrear,handle,trim,panel').split(',')
for name, fn in [(k, f) for k, f in list(views.items()) + list(crops.items()) if k in SEL]:
    t = time.time(); fn(); full = name in views
    sc.render.resolution_x, sc.render.resolution_y = (1600, 900) if full else (1000, 750)
    sc.render.filepath = f'{out}/{tag}-{name}.png'; bpy.ops.render.render(write_still=True)
    print('RENDER', tag, name, round(time.time() - t, 1), flush=True)
