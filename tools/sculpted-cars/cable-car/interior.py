"""No. 19 | Passenger saloon, grip well and truck assembly. Blender 4.2 LTS.
Build from the adjacent coachwork and rail truck masters, both read-only.
"""
import bpy, bmesh, numpy as np
import math, random, os, sys, time
from math import sin, cos, pi, sqrt, tau
from mathutils import Vector, Matrix
from collections import defaultdict
from pathlib import Path
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
ROOT = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
ROOT.mkdir(parents=True, exist_ok=True)
WORK = ROOT / 'cabin_work'
WORK.mkdir(exist_ok=True)
t0=time.time()
def info(*a): print('SALOON', round(time.time()-t0,1), *a,flush=True)
V=Vector
X,Y,Z=V((1,0,0)),V((0,1,0)),V((0,0,1))
def lin(a,b,n): return [a+(b-a)*i/n for i in range(n+1)]
def blend(a,b,t): return (1-t)*a+b*t
def clamp(t): return min(1,max(0,t))
def sgnroot(x,p): return math.copysign(abs(x)**p,x)
def rgb(s):
    def c(v):
        a=int(v,16)/255
        return a/12.92 if a<=.04045 else ((a+.055)/1.055)**2.4
    return tuple(c(s[i:i+2]) for i in [0,2,4]) + (1,)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc=bpy.context.scene
sc.unit_settings.system='METRIC'
sc.unit_settings.scale_length=1
sc.unit_settings.length_unit='METERS'
sc.render.engine='CYCLES'
sc.cycles.device='GPU'
sc.cycles.samples=96
sc.cycles.use_denoising=True
sc.cycles.max_bounces=14
sc.cycles.transparent_max_bounces=18
sc.cycles.transmission_bounces=12
sc.cycles.sample_clamp_indirect=10
sc.view_settings.view_transform='AgX'
sc.view_settings.look='AgX - Medium High Contrast'
bpy.context.preferences.filepaths.save_version=0
def device():
    prefs=bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type='OPTIX'
    prefs.get_devices()
    for d in prefs.devices:
        d.use=d.type=='OPTIX'
    gpu=[d.name for d in prefs.devices if d.use]
    assert gpu, 'OptiX GPU unavailable'
    info('OptiX',gpu)
device()
EX=bpy.data.collections.new("Interior")
sc.collection.children.link(EX)
world=bpy.data.worlds.new("Daylight")
world.use_nodes=True
world.node_tree.nodes.get('Background').inputs['Color'].default_value=(.62,.66,.7,1)
world.node_tree.nodes.get('Background').inputs['Strength'].default_value=.6
sc.world=world
# All fibre and pore patterns are generated in Blender and stored in packed maps.
mats={}
woodmats=set()
def material(name,hx,metal=0,rough=.34,coat=0,cr=.19,trans=0,ior=1.46,alpha=1):
    m=bpy.data.materials.new(name)
    m.use_nodes=True
    m.diffuse_color=rgb(hx)[:3]+(alpha,)
    p=m.node_tree.nodes.get("Principled BSDF")
    for key,v in {'Base Color':rgb(hx),'Metallic':metal,'Roughness':rough,
                  'Coat Weight':coat,'Coat Roughness':cr,'Transmission Weight':trans,
                  'IOR':ior,'Alpha':alpha}.items():
        p.inputs[key].default_value=v
    m.roughness=rough
    m.metallic=metal
    if alpha<1 or trans:
        m.surface_render_method='DITHERED'
        m.use_transparency_overlap=False
    mats[name]=m
    return m
def temper(m,scale,depth,strength):
    n=m.node_tree.nodes
    link=m.node_tree.links.new
    p=n.get('Principled BSDF')
    uv=n.new('ShaderNodeTexCoord');uv.location=(-920,-120)
    noise=n.new('ShaderNodeTexNoise');noise.location=(-705,-120)
    noise.inputs['Scale'].default_value=scale
    noise.inputs['Detail'].default_value=3.4
    bump=n.new('ShaderNodeBump');bump.location=(-396,-130)
    bump.inputs['Strength'].default_value=strength
    bump.inputs['Distance'].default_value=depth
    link(uv.outputs['Object'],noise.inputs['Vector'])
    link(noise.outputs['Fac'],bump.inputs['Height'])
    link(bump.outputs['Normal'],p.inputs['Normal'])
    return m

# Shared finishes taken directly from the two coachbuilder masters.
def finishes(src,keys):
    with bpy.data.libraries.load(str(ROOT/src),link=False) as (a,b):
        b.materials=[next(n for n in a.materials if n.startswith(k+' · ') or n==k) for k in keys]
    return b.materials
(OAK,CEDAR,SAPELE,TEAK,RED,LIP,CREAM,BONE,SOFF,IRON,BLACK,STEEL,BRASS,GOLD,BRONZE,GILT,NUM,LET,PATINA,SHADOW)=finishes('exterior.blend','01 02 03 04 05 06 09 10 11 15 16 17 18 19 20 21 22 23 24 25'.split())
CAST,GRAPH,FORGE,WEAR=finishes('wheel_unit.blend',['Truck | '+n for n in ['Foundry black','Graphite casting','Forged iron','Rubbed edges']])
woodmats.update((OAK,CEDAR,SAPELE,TEAK,CAST,GRAPH,FORGE,WEAR))
HIDE=temper(material('Saloon | Saddle hide','703109',.014,.39,.08,.25),750,.00036,.33)
WELT=material('Saloon | Leather edge','B06629',0,.4)
SEAM=material('Saloon | Waxed linen','E0AD62',.02,.49)
CORD=temper(material('Saloon | Bell braid','A27436',.23,.46),870,.00025,.32)
NICKEL=material('Saloon | Polished nickel','AE9E89',.89,.26)
EBON=temper(material('Saloon | Ribbed ebonite','211D19',.18,.33,.15,.21),425,.00011,.18)
OIL=material('Saloon | Blackened well','0F0B0B',.05,.72)
GLOBE=material('Saloon | Lit opaline glass','FFF0CF',0,.21,.42,.105)
p=GLOBE.node_tree.nodes.get('Principled BSDF')
p.inputs['Emission Color'].default_value=rgb('FFCF81')
p.inputs['Emission Strength'].default_value=4.3
PAPER=material('Saloon | Ivory card stock','F3D6A0',.015,.63)
TEAL=material('Saloon | Prussian blue ink','123942',0,.55)
SEA=material('Saloon | Blue green ink','31827C',0,.54)
VERM=material('Saloon | Vermilion ink','B8351E',0,.55)
SUN=material('Saloon | Ochre ink','F3A539',0,.55)
# Geometry and grain conventions shared with the adjacent exterior study.
class Batch:
    def __init__(self):
        self.verts=[]; self.faces=[]; self.idx=[]; self.slots={}; self.uv={}
    def add(self,verts,faces,m,grain=None):
        if not verts or not faces:return
        k=len(self.verts);f0=len(self.faces)
        self.verts.extend(verts)
        self.faces.extend([tuple(k+i for i in f) for f in faces])
        mi=self.slots.setdefault(m,len(self.slots))
        self.idx.extend([mi]*len(faces))
        if m in woodmats:
            dims=np.ptp(np.array(verts),axis=0)
            axis=int(dims.argmax()) if grain is None else grain
            d=sorted([i for i in range(3) if i!=axis],key=lambda j:-dims[j])
            off=(rng.random(),rng.random())
            self.uv[f0]=(len(faces),axis,d[0],d[1],off,m in (CAST,GRAPH,FORGE,WEAR))
batches=defaultdict(Batch)
rng=random.Random(1906)
name='Start'
def part(s):
    global name
    name=s
def add(verts,faces,m,bevel=0,grain=None):
    batches[(name,bevel)].add(verts,faces,m,grain)
def box(c,d,m,b=0,grain=None,orient=None):
    x,y,z=c
    a,h,k=[v*.5 for v in d]
    corners=[(-a,-h,-k),(a,-h,-k),(a,h,-k),(-a,h,-k),(-a,-h,k),(a,-h,k),(a,h,k),(-a,h,k)]
    if orient is None: verts=[(x+u,y+v,z+w) for u,v,w in corners]
    else: verts=[tuple(V(c)+orient@V(uvw)) for uvw in corners]
    add(verts,[(3,2,1,0),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)],m,b,grain)
def slab(x0,x1,y0,y1,z0,z1,m,b=0,grain=None):
    box(((x0+x1)/2,(y0+y1)/2,(z0+z1)/2),(abs(x1-x0),abs(y1-y0),abs(z1-z0)),m,b,grain)
def rect(P,u0,u1,v0,v1,d0,d1,m,b=0,grain=None):
    poly(P,[(u0,v0),(u1,v0),(u1,v1),(u0,v1)],d0,d1,m,b,grain)
def poly(P,pts,d0,d1,m,b=0,grain=None):
    n=len(pts)
    verts=[P(u,v,d) for d in [d0,d1] for u,v in pts]
    faces=[tuple(range(n-1,-1,-1)),tuple(range(n,2*n))]
    faces.extend((i,(i+1)%n,(i+1)%n+n,i+n) for i in range(n))
    add(verts,faces,m,b,grain)
def grid(coord,nu,nv,m,b=0,grain=None,solid=True):
    # Parametric skin with sealed edges. Both faces share the same transverse sampling.
    width=nu+1;num=width*(nv+1)
    verts=[coord(i/nu,j/nv,k) for k in range(2 if solid else 1) for j in range(nv+1) for i in range(nu+1)]
    faces=[]
    for j in range(nv):
        for i in range(nu):
            a=j*width+i
            faces.append((a,a+1,a+1+width,a+width))
            if solid:faces.append((a+num+width,a+num+1+width,a+num+1,a+num))
    if solid:
        outline=list(range(nu))+[j*width+nu for j in range(nv)]+[nv*width+i for i in range(nu,0,-1)]+[j*width for j in range(nv,0,-1)]
        for a,c in zip(outline,outline[1:]+outline[:1]):faces.append((c,a,num+a,num+c))
    add(verts,faces,m,b,grain)
def band(P,u0,u1,low,high,d0,d1,m,b=0,n=20,grain=None):
    def at(i,j,k):
        u=blend(u0,u1,i)
        v0=low(u) if callable(low) else low
        v1=high(u) if callable(high) else high
        return P(u,blend(v0,v1,j),blend(d0,d1,k))
    grid(at,n,1,m,b,grain)
def arc(cx,cy,rx,ry,a,b,n=12):
    return [(cx+rx*cos(t),cy+ry*sin(t))for t in lin(a,b,n)]
def roundrect(x0,x1,y0,y1,r,n=10):
    return sum([arc(cx,cy,r,r,q*pi/2,(q+1)*pi/2,n) for q,(cx,cy) in enumerate([(x1-r,y1-r),(x0+r,y1-r),(x0+r,y0+r),(x1-r,y0+r)])],[])
def loft(rings,m,b=0,loop=False,caps=True,grain=None):
    ns=len(rings); n=len(rings[0])
    verts=[p for row in rings for p in row]
    faces=[]
    for i in range(ns if loop else ns-1):
        j=(i+1)%ns
        for a in range(n):
            c=(a+1)%n
            faces.append((n*i+a,n*i+c,n*j+c,n*j+a))
    if caps and not loop:faces.extend([tuple(range(n-1,-1,-1)),tuple(range((ns-1)*n,ns*n))])
    add(verts,faces,m,b,grain)
def frame(axis):
    t=V(axis).normalized()
    u=Z.cross(t).normalized() if abs(t.z)<.99 else X.cross(t).normalized()
    v=t.cross(u).normalized()
    return u,v,t
def lathe(pos,prof,m,axis=Z,n=32,b=0,closed=False,start=0):
    ox,oy,oz=pos
    U,W,T=frame(axis)
    circle=[cos(a)*U+sin(a)*W for a in [start+i*tau/n for i in range(n)]]
    rings=[]
    for h,r in prof:
        cx,cy,cz=ox+h*T.x,oy+h*T.y,oz+h*T.z
        rings.append([(cx+r*q.x,cy+r*q.y,cz+r*q.z) for q in circle])
    loft(rings,m,b,loop=closed)
def rod(a,c,r,m,n=24,b=0):
    t=V(c)-V(a)
    if t.length>1.e-6:lathe(a,[(0,r),(t.length,r)],m,t,n,b)
def ball(c,r,m,n=20,l=12,axis=Z,elong=1):
    lathe(c,[(sin(q)*r*elong,r*cos(q))for q in lin(-pi/2+.032,pi/2-.032,l)],m,axis,n)
def torus(c,R,r,m,axis=Z,n=32,nv=10):
    lathe(c,[(r*sin(i*tau/nv),R+r*cos(i*tau/nv)) for i in range(nv)],m,axis,n,closed=True)
def tube(path,r,m,n=12,loop=False,grain=None):
    ps=[V(p) for p in path]
    rings=[];N=len(ps)
    for i,p in enumerate(ps):
        a=ps[(i-1)%N] if loop or i else p
        c=ps[(i+1)%N] if loop or i<N-1 else p
        tangent=((p-a).normalized()+(c-p).normalized()).normalized()
        if tangent.length<.1:tangent=(c-a).normalized()
        if not i:u=frame(tangent)[0]
        v=tangent.cross(u).normalized()
        u=v.cross(tangent).normalized()
        rad=r(i/(N if loop else N-1)) if callable(r) else r
        rings.append([tuple(p+rad*(u*cos(j*tau/n)+v*sin(j*tau/n))) for j in range(n)])
    loft(rings,m,0,loop=loop,grain=grain)
def bez(pts,n=12):
    a,b,c,d=[V(p) for p in pts]
    return [tuple(a*(1-t)**3+3*b*t*(1-t)**2+3*c*t*t*(1-t)+d*t**3)for t in lin(0,1,n)]
def chain(*paths):
    return sum([list(p[:-1]) for p in paths],[])+[paths[-1][-1]]
def fast(pos,axis,r=.009,m=BRASS,slot=False,n=12):
    lathe(pos,[(-.18*r,.90*r),(.08*r,r),(.27*r,.88*r),(.43*r,.54*r),(.46*r,.27*r)],m,axis,n)
    if slot:
        U,W,T=frame(axis)
        a=rng.uniform(-pi,pi)
        direction=U*cos(a)+W*sin(a)
        at=V(pos)+T*(r*.407)
        rod(at-direction*r*.60,at+direction*r*.60,r*.073,PATINA,6)
def nut(pos,axis,r=.011,m=BRASS):
    lathe(pos,[(0,r*1.2),(.18*r,1.2*r),(.23*r,1.06*r)],m,axis,16)
    lathe(pos,[(.2*r,r),(.80*r,r),(.93*r,.8*r)],m,axis,6)
def side(s,y):
    return lambda u,v,d:(u,s*(y+d),v)
def end(s,x):
    return lambda u,v,d:(s*(x+d),u,v)
def xy(u,v,d): return (u,v,d)
def yz(u,v,d): return (d,u,v)
def xz(u,v,d): return (u,d,v)
def build():
    info('building',len(batches),'mesh batches')
    objects=defaultdict(list)
    deps=bpy.context.evaluated_depsgraph_get()
    for j,((label,bev),q) in enumerate(list(batches.items())):
        me=bpy.data.meshes.new(label)
        me.from_pydata(q.verts,[],q.faces)
        for m in q.slots:me.materials.append(m)
        me.polygons.foreach_set('material_index',np.asarray(q.idx,dtype=np.int32))
        me.update()
        if q.uv:
            uv=me.uv_layers.new(name="UVMap")
            for start,(cnt,a,l,h,off,metal) in q.uv.items():
                for ii in range(start,start+cnt):
                    face=me.polygons[ii]
                    across=abs(face.normal[a])>.84
                    if metal:
                        flat=max(range(3),key=lambda i:abs(face.normal[i]))
                        u,v=[k for k in range(3) if k!=flat]
                    for li in face.loop_indices:
                        p=me.vertices[me.loops[li].vertex_index].co
                        uv.data[li].uv=(off[0]+p[u]/.403,off[1]+p[v]/.403) if metal else (off[0]+(p[h]*1.75 if across else p[a])/2.73,off[1]+(p[l]+(p[h]*.91 if not across else 0))/.675)
        bm=bmesh.new();bm.from_mesh(me)
        # Retessellate planar serifs after positioning at final float precision.
        if 'Letterpress' in label or 'enamel car plate' in label:
            caps=[f for f in bm.faces if len(f.verts)==3]
            edges=[e for e in bm.edges if all(len(f.verts)==3 for f in e.link_faces)]
            bmesh.ops.beautify_fill(bm,faces=caps,edges=edges,method='AREA')
        bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
        bm.normal_update()
        for f in bm.faces:f.smooth=True
        for e in bm.edges:e.smooth=e.calc_face_angle(0)<.58
        bm.to_mesh(me);bm.free();me.update()
        ob=bpy.data.objects.new(label,me)
        EX.objects.link(ob)
        if bev:
            mod=ob.modifiers.new('Edge radii','BEVEL')
            mod.width=bev
            mod.segments=3 if bev>=.0015 else 2
            mod.limit_method='ANGLE';mod.angle_limit=.58
            mod.affect='EDGES';mod.harden_normals=True
            mod.use_clamp_overlap=False
            mod.mark_sharp=True
            mod.loop_slide=True
            normal=ob.modifiers.new('Polished faces','WEIGHTED_NORMAL')
            normal.keep_sharp=True;normal.weight=65
        objects[label].append(ob)
        del batches[(label,bev)]
    bpy.context.view_layer.update()
    info('applying mouldings to',len(objects),'assemblies')
    for label,obs in objects.items():
        for ob in obs:
            if ob.modifiers:
                ev=ob.evaluated_get(deps)
                me=bpy.data.meshes.new_from_object(ev,preserve_all_data_layers=True,depsgraph=deps)
                old=ob.data;ob.modifiers.clear();ob.data=me
                bpy.data.meshes.remove(old)
    bpy.ops.object.select_all(action='DESELECT')
    for label,obs in objects.items():
        if len(obs)>1:
            for ob in obs:ob.select_set(True)
            bpy.context.view_layer.objects.active=obs[0]
            bpy.ops.object.join()
            obs[0].select_set(False)
        ob=obs[0]
        ob.name=label;ob.data.name=label
    bpy.context.view_layer.objects.active=None
    bpy.context.view_layer.update()
    info(len(EX.objects),'objects assembled')
fonts={}
def lettering(text,P,width,height,z,depth,m,thick=.003,tracking=1.08,bold=False):
    key='LiberationSerif-Bold' if bold else 'NotoSerif-Medium'
    if key not in fonts:
        path='/usr/share/fonts/'+('liberation'if bold else 'noto')+'/'+key+'.ttf'
        fonts[key]=bpy.data.fonts.load(path)
    curve=bpy.data.curves.new('Letterpress','FONT')
    curve.body=text;curve.font=fonts[key];curve.size=1
    curve.align_x='CENTER';curve.align_y='CENTER'
    curve.resolution_u=5;curve.space_character=tracking
    curve.extrude=.006;curve.bevel_depth=0;curve.bevel_resolution=2
    temp=bpy.data.objects.new('Letterpress',curve)
    sc.collection.objects.link(temp)
    bpy.context.view_layer.update()
    me=bpy.data.meshes.new_from_object(temp.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    bm=bmesh.new();bm.from_mesh(me)
    bmesh.ops.remove_doubles(bm,verts=list(bm.verts),dist=.000003)
    bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
    bm.to_mesh(me);bm.free()
    points=[tuple(p.co) for p in me.vertices]
    x0,y0,z0=np.min(points,axis=0)
    x1,y1,z1=np.max(points,axis=0)
    coords=[]
    for u,v,q in points:
        x=width*((u-x0)/(x1-x0)-.5)
        y=height*((v-y0)/(y1-y0)-.5)+(z(x)if callable(z)else z)
        t=depth+thick*(q-z0)/(z1-z0)
        coords.append(P(float(x),float(y),float(t)))
    add(coords,[tuple(f.vertices)for f in me.polygons],m)
    bpy.data.objects.remove(temp,do_unlink=True)
    bpy.data.meshes.remove(me);bpy.data.curves.remove(curve)
# Swept, concave coach-line corners, including bleed for the finish.
def liner(P,a,c,lo,hi,d,r,w,m=GILT,curved=False):
    pts=[]
    def line(u,v):pts.append((u,v))
    def span(u,v,h):
        for x in lin(u,v,52 if curved else 1)[:-1]:line(x,h(x)if callable(h)else h)
    def val(k,u):return k(u) if callable(k)else k
    def scoop(x,y,q):
        pts.extend(arc(x,y,r,r,q,q-pi/2,12)[:-1])
    span(a+r,c-r,lo)
    scoop(c,val(lo,c-r),pi)
    line(c,val(lo,c-r)+r)
    scoop(c,val(hi,c-r),-pi/2)
    span(c-r,a+r,hi)
    scoop(a,val(hi,a+r),0)
    line(a,val(hi,a+r)-r)
    scoop(a,val(lo,a+r),pi/2)
    rings=[]
    for i,(u,v) in enumerate(pts):
        t1=(V((u,v))-V(pts[i-1])).normalized()
        t2=(V(pts[(i+1)%len(pts)])-V((u,v))).normalized()
        avg=(t1+t2).normalized()
        n=V((-avg.y,avg.x))*.5*w/max(.35,avg.dot(t2))
        rings.append([P(u+n.x*q,v+n.y*q,d+k)for q,k in [(1,-.00015),(-1,-.00015),(-1,.00068),(1,.00068)]])
    loft(rings,m,loop=True)
def tablet(P,a,c,z0,z1,d0,d1,m,inset=.022,grain=None):
    rect(P,a,c,z0,z1,d0,d1,m,.002,grain)
    poly(P,roundrect(a+inset,c-inset,z0+inset,z1-inset,.009,5),d1-.001,d1+.006,m,.0021,grain)
    pts=roundrect(a+inset-.003,c-inset+.003,z0+inset-.003,z1-inset+.003,.009,6)
    tube([P(x,y,d1+.0014) for x,y in pts],.0026,SAPELE,8,True)

# Clerestory opening and main crown. All canopy brackets follow the same loft.
RW=1.219
def mainroof(x,y):
    q=(y/RW)**2
    t=clamp((abs(x)-3.045)/1.146)
    return 2.944-.285*q-(1-.945*q)*.121*t*t
def upperroof(x,y):
    return 3.246-.077*(y/.729)**2-.012*clamp((abs(x)-2.98)/.387)**2
def arch(u,mid,h,rise,half):
    # Circular segment with a prescribed centre rise, exactly tangent at the crown.
    radius=(half*half+rise*rise)/(2*rise)
    return h-radius+sqrt(max(.0001,radius*radius-(u-mid)**2))
def packed_glb(path):
    # Blender can export a tangent & UV stream for every material on a mixed mesh.
    # Keep those streams on the textured primitives only. No vertex is resampled.
    import struct, json
    raw=path.read_bytes()
    magic,ver,size,jlen,jtype=struct.unpack_from('<4sIIII',raw)
    assert magic==b'glTF' and ver==2 and size==len(raw)
    g=json.loads(raw[20:20+jlen])
    assert len(g['buffers'])==1 and not g.get('skins') and not g.get('animations')
    blen,btype=struct.unpack_from('<II',raw,20+jlen)
    data=memoryview(raw)[28+jlen:28+jlen+blen]
    # Restore the Blender groups. The exporter expands both truck meshes when
    # modifiers are evaluated. Only collapse copies whose streams match byte-for-byte.
    nodes=g['nodes'];scene=g['scenes'][g['scene']]
    groups=[]
    for name in ['Exterior','Wheels','Interior']:
        objects={o.name for o in sc.collection.children[name].objects}
        children=[i for i in scene['nodes']if nodes[i]['name'] in objects]
        assert len(children)==len(objects)
        groups.append(len(nodes))
        nodes.append(dict(name=name,children=children))
    assert sum(len(nodes[i]['children']) for i in groups)==len(scene['nodes'])
    scene['nodes']=groups
    fwd,aft=(nodes[i]['children'] for i in nodes[groups[1]]['children'])
    assert len(fwd)==len(aft)==1005
    def payload(i):
        v=g['bufferViews'][g['accessors'][i]['bufferView']]
        k=v.get('byteOffset',0)
        return data[k:k+v['byteLength']]
    for x,y in zip(fwd,aft):
        u,v=nodes[x],nodes[y]
        assert u['name']==v['name']
        m,n=(g['meshes'][i['mesh']]['primitives']for i in (u,v))
        assert len(m)==len(n)
        for a,b in zip(m,n):
            assert a['material']==b['material'] and a['attributes'].keys()==b['attributes'].keys()
            assert payload(a['indices'])==payload(b['indices'])
            assert all(payload(a['attributes'][k])==payload(b['attributes'][k]) for k in a['attributes'])
        v['mesh']=u['mesh']
        # Both instances share one unit in local rail space. Preserve the pivot
        # from the source, free of float cancellation at either world offset.
        x0,y0,z0=bpy.data.objects[u['name']].location
        v['translation']=u['translation']=[x0,z0,-y0]
    used=sorted({n['mesh'] for n in nodes if 'mesh' in n})
    ids={q:i for i,q in enumerate(used)}
    for n in nodes:
        if 'mesh' in n:n['mesh']=ids[n['mesh']]
    g['meshes']=[g['meshes'][q] for q in used]
    prim=[p for mesh in g['meshes']for p in mesh['primitives']]
    # Preserve every vertex in the read-only truck. Omit only index triples
    # with zero geometric area (coincident bevel points on the equaliser).
    patches={}
    for i in fwd:
        for prim_data in g['meshes'][nodes[i]['mesh']]['primitives']:
            pos=np.frombuffer(payload(prim_data['attributes']['POSITION']),dtype='<f4').reshape(-1,3)
            acc=g['accessors'][prim_data['indices']]
            t=np.frombuffer(payload(prim_data['indices']),dtype={5123:'<u2',5125:'<u4'}[acc['componentType']]).reshape(-1,3)
            f=pos[t].astype('d')
            valid=np.any(np.cross(f[:,1]-f[:,0],f[:,2]-f[:,0])!=0,axis=1)
            if not valid.all():
                assert 'dropped equaliser' in nodes[i]['name']
                info('GLB skipped zero-area triples',nodes[i]['name'],int((~valid).sum()))
                patches[acc['bufferView']]=t[valid].tobytes()
                acc['count']=int(valid.sum())*3
    keep=set()
    for p in prim:
        attrs=p['attributes']
        material=g['materials'][p['material']]
        if 'normalTexture' not in material:
            attrs.pop('TANGENT',None)
            if 'baseColorTexture' not in material['pbrMetallicRoughness']:
                attrs.pop('TEXCOORD_0',None)
        else:
            assert 'TANGENT' in attrs and 'TEXCOORD_0' in attrs
        keep.update(attrs.values())
        keep.add(p['indices'])
    remap={v:i for i,v in enumerate(sorted(keep))}
    g['accessors']=[g['accessors'][i]for i in sorted(keep)]
    for p in prim:
        p['indices']=remap[p['indices']]
        p['attributes']={k:remap[i] for k,i in p['attributes'].items()}
    views=set(e['bufferView'] for e in g['accessors']+g['images'])
    blobs=bytearray()
    ids={}
    items=[]
    for j in sorted(views):
        ids[j]=len(items)
        v=g['bufferViews'][j]
        offset=v.get('byteOffset',0)
        v['byteOffset']=len(blobs)
        payload_bytes=patches.get(j,data[offset:offset+v['byteLength']])
        v['byteLength']=len(payload_bytes)
        blobs.extend(payload_bytes)
        blobs.extend(bytes(-len(blobs)%4))
        items.append(v)
    for e in g['accessors']+g['images']:e['bufferView']=ids[e['bufferView']]
    g['bufferViews']=items
    g['buffers'][0]['byteLength']=len(blobs)
    txt=json.dumps(g,ensure_ascii=False,separators=(',',':')).encode()
    txt+=b' '*(-len(txt)%4)
    total=28+len(txt)+len(blobs)
    with path.open('wb')as f:
        f.write(struct.pack('<4sIIII',magic,ver,total,len(txt),jtype))
        f.write(txt)
        f.write(struct.pack('<II',len(blobs),btype))
        f.write(blobs)
    info('GLB',len(g['meshes']),'meshes',len(g['materials']),'finishes',len(g['images']),'images',total,'bytes')

A,B=-2.928,.370
MID=(A+B)/2
BAYS=lin(-2.984,.429,4)
CENS=[(p+q)/2 for p,q in zip(BAYS,BAYS[1:])]
def side_name(s):return 'Port' if s>0 else 'Starboard'
def plinth():
    part('90 | Saloon • fitted teak floor')
    # Independent longitudinal planks on the structural subfloor, with paired bronze fixings.
    n=21
    for i in range(n):
        lo=blend(-.8785,.8785,i/n)+.00065
        hi=blend(-.8785,.8785,(i+1)/n)-.00065
        slab(-2.9425 if max(abs(lo),abs(hi))<.55 else -2.9285,.3774 if max(abs(lo),abs(hi))<.40 else .3705,lo,hi,.66625,.683,TEAK,.00135,0)
        for x in lin(-2.891,.323,9):
            if abs((lo+hi)/2)>.47:continue
            fast((x,(lo+hi)*.5,.6827),Z,.0054,BRASS,True,16)
    for x in [-2.932,.364]:
        slab(x-.010,x+.010,-.397,.397,.6827,.686,BRASS,.0008)
        for y in lin(-.365,.365,6):fast((x,y,.686),Z,.0039,BRONZE,True)
def settle(s):
    # Positive profile coordinates run from the wall toward the centre aisle.
    label='91 | '+side_name(s)+' • '
    a,c=A+.014,B-.014
    def p(u,z,d):return (u,s*(.899-d),z)
    def q(u,z,d):return (d,s*(.899-u),z)
    part(label+'wainscot and skirt')
    rect(p,a,c,.692,1.50,-.003,.009,SAPELE,.003,0)
    rect(p,a,c,1.475,1.527,-.003,.018,CEDAR,.0035,0)
    rect(p,a,c,1.511,1.53,.011,.025,OAK,.003,0)
    rect(p,a+.017,c-.017,.692,1.064,.005,.434,SAPELE,.005,0)
    rect(p,a,c,.683, .754,.022,.465,CEDAR,.003,0)
    rect(p,a,c,.747, .767,.422,.457,OAK,.0028,0)
    rect(p,a,c,.998,1.078,.011,.466,CEDAR,.004,0)
    rect(p,a,c,1.039,1.063,.443,.475,OAK,.004,0)
    rect(p,a,c,.688,.706,.449,.47,SAPELE,.003,0)
    stiles=lin(a+.035,c-.035,4)
    for u in stiles:
        rect(p,u-.028,u+.028,.746,1.008,.424,.466,CEDAR,.003,2)
        rect(p,u-.029,u+.029,.689,.751,.452,.468,CEDAR,.002,2)
    for i,(lo,hi) in enumerate(zip(stiles,stiles[1:])):
        rect(p,lo+.027,hi-.027,.761,1.003,.432,.447,CEDAR,.003,0)
        rect(p,lo+.052,hi-.052,.786,.98,.445,.452,CEDAR,.0028,0)
        for z in [.778,.988]:
            rect(p,lo+.033,hi-.033,z-.007,z+.007,.446,.458,OAK,.0025,0)
        for x in [lo+.039,hi-.039]:
            rect(p,x-.007,x+.007,.774,.995,.442,.458,OAK,.002,2)
    part(label+'bent oak cheek pieces')
    rim=[(.469,1.060),(.487,1.066),(.5,1.083),(.5,1.105),(.492,1.122),(.48,1.13),
         (.447,1.131),(.37,1.122),(.214,1.11),(.152,1.112),(.125,1.119),(.101,1.136),
         (.087,1.169),(.078,1.22),(.05,1.432),(.04,1.48),(.034,1.499),(.029,1.505),
         (.008,1.505),(.006,1.434),(.012,1.275),(.012,1.051),(.419,1.05)]
    for x in [a+.012,c-.012]:
        poly(q,rim,x-.012,x+.012,CEDAR,.003,2)
        rect(q,.023,.449,.731,1.056,x-.01,x+.01,CEDAR,.0026,2)
    for x in stiles:
        poly(q,[(.01,1.053),(.099,1.055),(.035,1.461),(.007,1.461)],x-.023,x+.023,CEDAR,.003,2)
    part(label+'steamed oak slats')
    # Bullnose, waterfall seat, lumbar return and gently raked back.
    curve=[(.478,1.132),(.428,1.128),(.377,1.122),(.326,1.116),(.275,1.112),
           (.224,1.11),(.173,1.111),(.134,1.116),(.105,1.131),(.088,1.159),
           (.08,1.207),(.073,1.255),(.066,1.303),(.059,1.351),(.052,1.399),(.045,1.447),(.038,1.495)]
    fixings=[]
    for i,(u,v) in enumerate(zip(curve,curve[1:])):
        t=(V(v)-V(u)).normalized()
        normal=V((t.y,-t.x))
        u=V(u)+.00115*t;v=V(v)-.00115*t
        profile=[u,v,v-.024*normal,u-.024*normal]
        if not i:
            profile=[v,(.462,1.132),(.474,1.132),(.485,1.129),(.495,1.122),(.501,1.112),(.503,1.101),(.502,1.09),(.498,1.079),(.489,1.071),(.477,1.067),(.461,1.066),(.454,1.102),(.4295,1.104)]
        poly(q,profile,a+.021,c-.021,OAK,.00265,0)
        d,z=(u+v)*.5+normal*.00015
        for x in [a+.044,*stiles[1:4],c-.044]:
            fixings.append((q(d,z,x),V((0,-s*normal.x,normal.y))))
    cap=[(.013,1.481),(.039,1.487),(.043,1.494),(.041,1.502),(.036,1.509),(.027,1.513),(.004,1.513),(.002,1.494)]
    poly(q,cap,a+.01,c-.01,OAK,.002,0)
    part(label+'countersunk brass screws')
    for pos,N in fixings:
        torus(pos,.0061,.00089,BRONZE,N,16,6)
        fast(pos,N,.0057,BRASS,True,16)
    for x in stiles:fast(q(.018,1.513,x),Z,.0053,BRASS,True)
def sashes(s):
    part('92 | '+side_name(s)+' • sash hardware')
    for x,mid in enumerate(CENS):
        y=s*.8985
        for z in [2.161]:
            rod((mid-.329,y,z),(mid+.329,y,z),.011,BRASS,28)
            for e in [-1,1]:
                u=mid+e*.324
                lathe((u,y,z),[(-.006,.012),(-.002,.016),(.006,.016),(.008,.019),(.015,.019)],BRASS,X*e,32)
                torus((u,y,z),.014,.0016,GOLD,X,24,8)
                box((mid+e*.339,s*.907,z),(.024,.016,.054),BRONZE,.002)
                for h in [-.019,.019]:fast((mid+e*.339,s*.899,z+h),-s*Y,.0039,GOLD,True)
        rod((mid-.34,s*.886,1.555),(mid+.34,s*.886,1.555),.007,BRONZE,20)
        rect(side(s,0),mid-.369,mid+.369,1.534,1.557,.881,.9035,CREAM,.0027)
    for x in BAYS[1:4]:
        rect(side(s,0),x-.037,x+.037,1.525,2.549,.894,.9028,CREAM,.0022,2)
        for k in [-.036,.036]:rod((x+k,s*.895,1.53),(x+k,s*.895,2.549),.0038,BONE,12)
def bulkhead():
    # The partition in the master has glazing and a finished public face.
    # Fit the room-side jamb linings and edge pulls immediately behind it.
    def F(u,z,d):return (.3705-d,-u,z)
    def R(u,z,d):return (-2.928+d,u,z)
    part('93 | Forward • cab-side mouldings')
    for s in [-1,1]:
        lo,hi=sorted([.473*s,.8974*s])
        rect(F,lo,hi,.692,1.516,0,.009,RED,.002)
        rect(F,lo,hi,.692,.757,.003,.02,LIP,.003,1)
        rect(F,lo,hi,1.464,1.533,.001,.022,CEDAR,.003,1)
        rect(F,lo,hi,1.518,1.55,.009,.027,OAK,.003,1)
        for k,w in [(.018,.006),(.037,.0035)]:
            liner(F,lo+k,hi-k,.778+k,1.441-k,.00915,.011,w)
        rect(F,lo,hi,2.506,2.572,0,.018,SAPELE,.003,1)
        band(F,lo,hi,lambda x:arch(x,s*.685,2.45,.073,.212),2.527,.001,.022,CEDAR,.003,24,1)
        for u in [lo+.016,hi-.016]:
            rect(F,u-.016,u+.016,1.528,2.486,.001,.022,CEDAR,.0028,2)
        rod(F(lo+.027,2.172,.02),F(hi-.027,2.172,.02),.01,BRASS)
        for u in [lo+.029,hi-.029]:ball(F(u,2.172,.02),.015,BRASS,20,12)
        u=.438*s
        rect(F,u-.037,u+.037,.688,2.57,0,.027,CEDAR,.004,2)
        rect(F,u-.034,u+.034,2.515,2.561,.016,.035,SAPELE,.003)
        poly(F,roundrect(u-.022,u+.022,1.381,1.578,.021),.0268,.0313,BRASS,.001)
        poly(F,roundrect(u-.012,u+.012,1.406,1.553,.0115),.031,.032,PATINA,.0004)
        poly(F,roundrect(u-.009,u+.009,1.410,1.547,.0085),.0318,.0324,SHADOW)
        for z in [1.393,1.565]:fast(F(u,z,.0314),-X,.0033,BRONZE,True)
        for z in [.79,2.373]:
            lathe(F(.399*s,z,.01),[(-.026,.006),(.026,.006)],BRASS,Z,18,.0008)
            for dz in [-.025,.025]:ball(F(.399*s,z+dz,.01),.006,GOLD,16,8)
    rect(F,-.43,.43,2.493,2.557,0,.021,SAPELE,.003,1)
    rect(F,-.432,.432,2.491,2.507,.016,.029,CEDAR,.002,1)
    part('94 | Rear • raised door panels and jambs')
    for s in [-1,1]:
        a,c=sorted([s*.006,s*.55])
        rect(R,a,c,.719,1.541,-.021,.007,CEDAR,.003,2)
        tablet(R,a+.064,c-.064,.801,1.445,.006,.014,SAPELE,.025,2)
        rect(R,a,c,.717,.795,.002,.018,CEDAR,.003,1)
        rect(R,a+.01,c-.01,.721,.763,.016,.0188,BRONZE,.001,1)
        for u in [a+.027,c-.027]:
            rect(R,u-.027,u+.027,.766,2.46,-.011,.02,CEDAR,.003,2)
            rect(R,u-.020,u-.014,.785,2.456,.018,.024,SAPELE,.0013,2)
        rect(R,a,c,1.447,1.561,-.012,.017,CEDAR,.003,1)
        rect(R,a,c,2.367,2.472,-.011,.017,CEDAR,.003,1)
        for z in [1.564,2.356]:
            rect(R,a+.052,c-.052,z-.010,z+.01,-.022,.019,OAK,.002,1)
        for u in (a+.061,c-.061):rect(R,u-.01,u+.01,1.565,2.358,-.022,.018,SAPELE,.0016,2)
        u=s*.066
        poly(R,roundrect(u-.025,u+.025,1.377,1.643,.024,9),.019,.025,BRONZE,.0015)
        path=chain(arc(.039,1.438,.032,.032,-pi/2,0),[(.071,1.438),(.071,1.583)],arc(.039,1.583,.032,.032,0,pi/2))
        tube([R(u,z,d) for d,z in [(.025,1.406)]+path+[(.025,1.615)]],.011,BRASS,24)
        for z in [1.406,1.615]:
            lathe(R(u,z,.025),[(0,.019),(.004,.019),(.008,.014),(.014,.012)],GOLD,X,28)
        for z in [1.389,1.632]:fast(R(u,z,.025),X,.0037,GOLD,True)
        lathe(R(u,1.317,.008),[(0,.018),(.007,.018),(.011,.014)],BRASS,X,32)
        rod(R(u,1.317,.018),R(u,1.317,.02),.005,PATINA,16)
        rect(R,.55*s,.62*s,.69,2.515,0,.02,SAPELE,.003,2)
        rect(R,.62*s,.892*s,1.5,1.533,0,.021,CEDAR,.003,1)
        for h in [1.887,2.123]:
            fast(R(.583*s,h,.02),X,.006,BRASS,True)
    rect(R,-.008,.008,.722,2.472,-.015,.016,SHADOW,.002)
    rod(R(0,.73,.02),R(0,2.464,.02),.006,BRASS,18)
    rect(R,-.624,.624,2.471,2.521,0,.03,CEDAR,.003,1)
    rect(R,-.631,.631,2.508,2.53,.012,.041,SAPELE,.003,1)
    rect(R,-.609,.609,.688,.716,0,.022,BRASS,.0018,1)
def clerestory():
    part('95 | Clerestory • tongue and groove ceiling')
    # Both roof radii follow the arches on the coach exterior. Leave an open row of lights.
    def crown(y):return upperroof(0,y)-.049
    def soff(y):return mainroof(0,y)-.063
    def boards(roof,a,b,n):
        edges=lin(a,b,n)
        for i,(lo,hi) in enumerate(zip(edges,edges[1:])):
            band(yz,lo+.00045,hi-.00045,lambda y:roof(y)-.013,roof,A,B,CREAM if i%4 else BONE,.001,4,0)
    boards(crown,-.555,.555,17)
    for s in [1,-1]:
        boards(soff,*sorted([.602*s,.897*s]),5)
        P=side(s,0)
        rect(P,A,B,2.633,2.707,.867,.895,CREAM,.002)
        rect(P,A,B,2.611,2.658,.861,.896,SOFF,.002)
        rect(P,A,B,2.607,2.623,.854,.897,BONE,.0025)
        rect(P,A,B,2.802,2.831,.524,.541,CREAM,.0027)
        rect(P,A,B,2.794,2.814,.517,.541,BONE,.0027)
        rect(P,A,B,2.827,2.919,.531,.550,CREAM,.0025)
        rect(P,A,B,2.901,2.923,.522,.552,BONE,.0028)
        rect(P,A,B,3.092,3.141,.527,.556,CREAM,.003)
        rect(P,A,B,3.102,3.12,.519,.551,BONE,.0021)
        for x in [-2.595,-2.076,-1.557,-1.038,-.519,0]:
            w=.032 if abs(x/.519-round(x/1.038)*2)<.01 else .013
            rect(P,x-w,x+w,2.92,3.097,.536,.558,CREAM,.0023)
            rect(P,x-w*.64,x+w*.64,2.924,3.093,.533,.539,BONE,.0013)
        for h in [2.927,3.089]:rod((A,s*.55,h),(B,s*.55,h),.0046,BRONZE,12)
    part('95 | Clerestory • arched ribs')
    for j,x in enumerate(lin(A+.059,B-.06,9)):
        band(yz,-.539,.539,lambda y:crown(y)-.051,lambda y:crown(y)-.012,x-.021,x+.021,CREAM,.0024,40)
        band(yz,-.526,.526,lambda y:crown(y)-.054,lambda y:crown(y)-.044,x-.026,x+.026,BONE,.0017,40)
        for s in [-1,1]:
            a,c=sorted([s*.596,s*.89])
            band(yz,a,c,lambda y:soff(y)-.054,lambda y:soff(y)-.012,x-.016,x+.016,CREAM,.002,16)
            band(yz,a,c,lambda y:soff(y)-.056,lambda y:soff(y)-.044,x-.021,x+.021,BONE,.0018,16)
            for y in [.488,.81]:
                z=(crown(y)-.054 if y<.6 else soff(y)-.056)
                fast((x,y*s,z),-Z,.0044,BRONZE,True)
    for x,e in [(A,1),(B,-1)]:
        part('95 | Clerestory • '+('aft' if e>0 else 'fore')+' arch')
        def P(u,z,d):return (x+e*d,e*u,z)
        band(P,-.537,.537,2.799,lambda y:crown(y)-.014,0,.036,CREAM,.0025,40)
        band(P,-.53,.53,lambda y:crown(y)-.079,lambda y:crown(y)-.053,.034,.055,BONE,.0025,40)
        band(P,-.894,.894,2.548,lambda y:soff(y)-.021,.001,.027,CREAM,.0027,60)
        band(P,-.888,.888,lambda y:soff(y)-.063,lambda y:soff(y)-.034,.026,.044,BONE,.0026,60)
        for s in [-1,1]:
            lo,hi=sorted([.329*s,.825*s])
            band(P,lo,hi,2.579,lambda y:soff(y)-.083,.026,.034,CREAM,.002,18)
            for u in [lo,hi]:rod(P(u,2.579,.034),P(u,soff(u)-.083,.034),.0035,BONE,12)
            tube([P(u,soff(u)-.083,.034)for u in lin(lo,hi,28)],.0035,BONE,12)
            rect(P,lo,hi,2.567,2.58,.027,.039,BONE,.002)
        def trans(y):return arch(y,0,2.702,.133,.44)
        band(P,-.432,.432,lambda y:trans(y)-.044,trans,.03,.057,CREAM,.0028,44)
        band(P,-.438,.438,lambda y:trans(y)-.014,lambda y:trans(y)+.001,.051,.063,BONE,.0026,44)
        band(P,-.41,.41,2.558,lambda y:max(2.56,trans(y)-.043),.026,.034,SOFF,0,36)
        rect(P,-.89,.89,2.537,2.562,.019,.053,SAPELE,.0026,1)
def lamps():
    # Opaline shades supply their own warm emission, including in the merged GLB.
    for i,x in enumerate([.103,-.923,-1.945]):
        part('96 | Pendant %d • brass ceiling rose and gallery'%(i+1))
        p=V((x,0,3.186))
        def turned(pr,m=BRASS):lathe(p,pr,m,-Z,64)
        turned([(0,.081),(.003,.086),(.009,.086),(.013,.079),(.015,.072),(.021,.068),(.023,.062),(.023,.049),(.028,.041),(.034,.035),(.037,.026)])
        turned([(.034,.026),(.039,.03),(.045,.03),(.049,.024),(.056,.022),(.084,.022),(.089,.026),(.094,.028),(.1,.028),(.105,.032),(.111,.032),(.116,.035),(.124,.046),(.13,.052),(.135,.056),(.147,.056),(.15,.054),(.153,.05)])
        for h,r in [(.01,.083),(.022,.063),(.043,.029),(.053,.023),(.086,.024),(.104,.031),(.139,.056),(.148,.055)]:
            torus(p-h*Z,r,.0022,GOLD,Z,56,8)
        for a in lin(.42,tau+.42,4)[:-1]:
            N=X*cos(a)+Y*sin(a)
            fast(p+.075*N-.014*Z,-Z,.0046,BRONZE,True)
            nut(p+.055*N-.143*Z,N,.0045,BRONZE)
        part('96 | Pendant %d • glowing opaline globe'%(i+1))
        profile=[(.145,.046),(.152,.05),(.156,.055)]
        profile+=[(.218+.079*sin(t),.083*cos(t))for t in lin(-.827,pi/2-.019,32)]
        turned(profile,GLOBE)
def strap(x,y,z,i):
    # Hanger, swivel, keeper, leather, bound edges and saddle stitches.
    p=V((x,y,z))
    lathe(p,[(-.014,.025),(-.012,.028),(.012,.028),(.014,.025)],BRASS,X,36)
    for h in [-.011,.011]:torus(p+h*X,.026,.0022,GOLD,X,36,8)
    lathe(p,[(.021,.011),(.028,.013),(.032,.014),(.035,.012),(.04,.009),(.126,.009),(.130,.012),(.137,.012),(.142,.014),(.148,.014)],BRASS,-Z,28)
    p=p-.056*Z
    torus(p-.074*Z,.012,.0017,GOLD,Z,24,8)
    angle=(1 if y<0 else -1)*[.35,.71,.82,.94][i]
    T=X*cos(angle)+Y*sin(angle)
    N=Z.cross(T)
    M=Matrix((T,N,Z)).transposed()
    for t in [-1,1]:
        box(p-.10*Z+t*.0095*N,(.030,.005,.034),BRONZE,.002,orient=M)
        fast(p-.100*Z+t*.012*N,t*N,.0054,GOLD,True,16)
    lathe(p,[(.112,.019),(.114,.022),(.119,.022),(.121,.019)],GOLD,-Z,32)
    # Cross-section follows the local tangent, avoiding twists at the bottom bend.
    profile=chain(bez([(-.005,.1),(-.005,.156),(-.042,.188),(-.042,.225)],24),
                  arc(0,.225,.042,.046,pi,0,30),
                  bez([(.042,.225),(.042,.188),(.005,.156),(.005,.1)],24))
    curve=[p+u*T-v*Z for u,v in profile]
    normals=[(curve[min(j+1,len(curve)-1)]-curve[max(j-1,0)]).normalized().cross(N) for j in range(len(curve))]
    rings=[[tuple(v+a*D+b*N)for a,b in roundrect(-.0038,.0038,-.012,.012,.0016,3)]for v,D in zip(curve,normals)]
    loft(rings,HIDE)
    for a in [-1,1]:
        tube([v+a*.0119*N for v in curve],.0016,WELT,10)
        for b in [-1,1]:
            path=[v+a*.0086*N+b*.0038*D for v,D in zip(curve,normals)]
            for j in range(3,len(path)-3,2):
                rod(path[j],path[j].lerp(path[j+1],.94),.00047,SEAM,5)
def rails(s):
    title='97 | '+side_name(s)+' • '
    y=s*.664;z=2.556
    part(title+'brass strap rail')
    rod((-2.878,y,z),(.328,y,z),.016,BRASS,36)
    for x,e in [(-2.898,1),(.341,-1)]:
        lathe((x,y,z),[(0,.041),(.006,.041),(.01,.035),(.012,.027),(.017,.024),(.026,.021),(.049,.021),(.053,.018)],BRASS,e*X,32)
        torus((x+e*.014,y,z),.026,.002,GOLD,X,32,8)
        for a in [0,pi]:fast((x+e*.008,y+.033*cos(a),z+.033*sin(a)),e*X,.0033,GOLD,True)
    for x in [BAYS[1],BAYS[3]]:
        lathe((x,y,z),[(-.015,.022),(.015,.022)],BRASS,X,30,.002)
        lathe((x,y,z),[(.012,.012),(.027,.012),(.033,.009),(.149,.009),(.153,.014),(.158,.014),(.165,.021),(.174,.024),(.179,.024)],BRASS,Z,28)
        for h in [.029,.152]:torus((x,y,z+h),.012,.0016,GOLD,Z,24,8)
        box((x,y,2.743),(.063,.057,.059),CREAM,.005)
    part(title+'leather hand loops')
    for i,x in enumerate(CENS):strap(x,y,z,i)
    # Full-height stanchions stay at the rear jambs, beyond the length of each settle.
    part(title+'vestibule grab pole')
    x=-2.809;y=.367*s
    rod((x,y,.704),(x,y,2.594),.016,BRASS,32)
    for h,sg in [(.683,1),(2.594,-1)]:
        p=V((x,y,h))
        lathe(p,[(0,.038),(.008,.038),(.013,.033),(.015,.026),(.022,.022),(.028,.021),(.059,.021),(.065,.025),(.069,.025),(.074,.017)],BRASS,sg*Z,36)
        for o in [.008,.029,.065]:torus(p+sg*o*Z,.022 if o>.01 else .035,.0018,GOLD,Z,28,8)
        for t in lin(.32,.32+tau,4)[:-1]:fast(p+V((.03*cos(t),.03*sin(t),.012*sg)),Z*sg,.0032,BRONZE,True)
    for h in [1.133,1.941]:
        lathe((x,y,h),[(-.029,.016),(-.025,.02),(-.021,.02),(-.018,.018),(-.011,.021),(-.005,.024),(.005,.024),(.011,.021),(.018,.018),(.021,.02),(.025,.02),(.029,.016)],GOLD,Z,32)
    for h in [2.584]:
        rod((x,y,h),(-2.884,y,h),.014,BRASS,24)
        lathe((-2.891,y,h),[(0,.03),(.012,.03),(.021,.021),(.025,.014)],BRASS,X,30)

def capnut(p,N,r=.012):
    p=V(p)
    lathe(p,[(-.00035,r*1.26),(.0025,r*1.26),(.003,r*1.14),(.0035,r*1.14)],FORGE,N,28)
    lathe(p,[(.003,r*.91),(.004,r),(.003+r*.87,r),(.005+r*.87,r*.84)],WEAR,N,6,.0006)
    lathe(p,[(.003+r*.85,r*.56),(.005+r*1.02,r*.56),(.006+r*1.02,r*.48)],FORGE,N,18)
def well():
    part('110 | Grip well • slot iron and guide')
    # Two flanged rails, a recessed dark bed and round-ended slot between them.
    a,b=1.808,2.702
    poly(xy,roundrect(a,b,-.062,.062,.021,8),.6829,.6855,OIL,.001)
    for s in [-1,1]:
        poly(xy,[(x,s*y)for x,y in roundrect(a,b,.022,.062,.009,5)],.685,.699,GRAPH,.0017)
        slab(a+.018,b-.018,s*.022,s*.026,.697,.7,WEAR,.0008)
        for x in [a+.026,2.17,2.61,b-.026]:fast((x,s*.044,.699),Z,.0068,WEAR,True)
    for x,e in [(a,1),(b,-1)]:
        slab(x+.003*e,x+.019*e,-.026,.026,.685,.699,GRAPH,.002)
        rod((x+.019*e,-.023,.698),(x+.019*e,.023,.698),.0014,WEAR,12)
    for y in [-.013,.013]:
        rod((a+.019,y,.688),(b-.019,y,.688),.0028,IRON,12)
def grip():
    part('111 | Grip • octagonal sole and bolted pedestal')
    P=V((2.442,.149,.68))
    def spin(pr,m=CAST,n=64,b=0):lathe(P,pr,m,Z,n,b)
    def R(t):return V((cos(t),sin(t),0))
    spin([(.0003,.172),(.004,.176),(.046,.176),(.052,.171),(.054,.165)],GRAPH,8,.0014)
    spin([(.052,.153),(.057,.159),(.065,.159),(.068,.156),(.069,.137),(.073,.130),(.078,.126),
          (.091,.122),(.232,.110),(.239,.113),(.241,.117),(.245,.132),(.251,.135),(.268,.135),(.272,.132),(.274,.125)])
    for h,r in [(.058,.159),(.067,.155),(.25,.134),(.271,.132)]:torus(P+h*Z,r,.00155,WEAR,Z,64,8)
    for k in range(8):
        t=(k+.5)*pi/4
        N=R(t);T=R(t+pi/2)
        points=[(.109,.073),(.144,.064),(.141,.073),(.137,.089),(.125,.216),(.125,.23),(.13,.244),(.108,.244),(.103,.237)]
        poly(lambda u,h,d:tuple(P+u*N+h*Z+d*T),points,-.009,.009,CAST,.0022)
        if k%2==0:
            capnut(P+.14*R(t+pi/8)+.068*Z,Z,.014)
            capnut(P+.11*R(t+pi/8)+.274*Z,Z,.012)
    for N in [Y,-Y,X,-X]:
        p=P+.154*Z+.11*N
        lathe(p,[(0,.02),(.007,.021),(.01,.02),(.013,.017),(.015,.017)],FORGE,N,32)
        torus(p+.014*N,.016,.0011,WEAR,N,30,8)
        fast(p+.015*N,N,.007,WEAR,True,20)
    spin([(.27,.079),(.277,.084),(.291,.084),(.295,.081),(.301,.075),(.309,.07),(.327,.069),
          (.333,.066),(.34,.065),(.345,.066),(.35,.062),(.354,.055),(.477,.044),(.485,.042),(.497,.042)],GRAPH)
    spin([(.34,.064),(.344,.067),(.357,.067),(.361,.064)],FORGE)
    spin([(.483,.042),(.486,.049),(.491,.05),(.517,.05),(.521,.046),(.522,.041)],FORGE)
    for h,r in [(.295,.08),(.344,.066),(.36,.065),(.489,.049),(.517,.049)]:torus(P+h*Z,r,.0013,WEAR,Z,48,8)
    part('111 | Grip • tapered spindle and fluted handle')
    D=V((-.114,-.061,1)).normalized()
    Q=P+.507*Z
    def shaft(prof,m,n=44):lathe(Q,prof,m,D,n)
    shaft([(0,.036),(.021,.036),(.05,.035),(.115,.033),(.277,.028),(.496,.023),(.632,.021),(.673,.021)],FORGE)
    shaft([(.627,.021),(.63,.026),(.633,.029),(.647,.029),(.65,.026),(.653,.025),(.779,.025),(.781,.029),(.785,.031),(.788,.034),(.795,.035),(.803,.034),(.810,.029),(.815,.021),(.818,.01)],EBON)
    for h in lin(.656,.776,11):torus(Q+h*D,.025,.0043,EBON,D,44,10)
    for h,r in [(.632,.027),(.649,.026),(.781,.029)]:torus(Q+h*D,r,.00145,WEAR,D,40,8)
    # Small foundry medallion on the face toward the passenger cabin.
    p=P+.154*Z-.132*X
    lathe(p,[(-.014,.027),(-.002,.028),(0,.027),(.002,.024)],PATINA,-X,36)
    torus(p-.002*X,.025,.0014,BRASS,-X,40,8)
    lettering('19',lambda u,v,d:tuple(p-u*Y+v*Z-d*X),.031,.022,0,.0022,NUM,.00055,1.07,True)
def brake():
    P=V((2.092,-.137,.68))
    part('112 | Track brake • service box and corner posts')
    def plate(w,d,z,h,m,b):box(P+z*Z,(w,d,h),m,b)
    plate(.221,.208,.029,.056,GRAPH,.006)
    plate(.205,.198,.057,.012,FORGE,.002)
    plate(.189,.182,.228,.338,CAST,.005)
    for s in [-1,1]:
        for e in [-1,1]:
            q=P+s*.087*X+e*.084*Y
            box(q+.227*Z,(.022,.023,.34),GRAPH,.003)
            rod(q+.064*Z+s*.009*X+e*.009*Y,q+.388*Z+s*.009*X+e*.009*Y,.002,FORGE,12)
    for N,T in [(X,Y),(Y,X),(-X,Y),(-Y,X)]:
        d=.094 if abs(N.x)>.5 else .091
        Q=P+N*d
        box(Q+Z*.225,((.013 if d==.094 else .148),(.148 if d==.094 else .013),.314),GRAPH,.003)
        for z in [.092,.367]:
            for h in [-.058,.058]:
                p=Q+T*h+z*Z+.006*N
                torus(p+.002*N,.0107,.0019,FORGE,N,20,8)
                fast(p+.0025*N,N,.0095,WEAR,True,20)
    plate(.206,.198,.392,.014,FORGE,.0022)
    plate(.23,.221,.408,.028,GRAPH,.004)
    plate(.22,.211,.423,.009,FORGE,.0017)
    for i in [-1,1]:
        for e in [-1,1]:capnut(P+X*(i*.085)+Y*(e*.078)+Z*.4275,Z,.0095)
    part('112 | Track brake • plunger and mushroom knob')
    def turned(pr,m=GRAPH,n=52):lathe(P,pr,m,Z,n)
    turned([(.426,.069),(.432,.072),(.458,.072),(.465,.063)],GRAPH,8)
    turned([(.459,.053),(.47,.055),(.477,.049),(.49,.044),(.502,.043),(.508,.041),(.572,.036),
            (.58,.033),(.593,.033),(.601,.029),(.61,.023),(.732,.021),(.738,.022)],FORGE)
    for h,r in [(.49,.049),(.573,.043),(.593,.035),(.726,.027)]:
        turned([(h,r-.003),(h+.003,r),(h+.014,r),(h+.017,r-.003)])
        torus(P+Z*(h+.014),r-.001,.0013,WEAR,Z,36,8)
    turned([(.734,.024),(.74,.029),(.749,.029),(.753,.034),(.755,.04),(.76,.046),(.767,.049),(.776,.05),
            (.782,.049),(.789,.046),(.796,.04),(.8,.033),(.803,.021),(.804,.012)],EBON,56)
    torus(P+.751*Z,.032,.002,FORGE,Z,40,10)
def treadle(x,s,label):
    part('113 | '+side_name(s)+' • '+label+' treadle')
    p=V((x,s*.49,.68))
    def q(u,v,w):return tuple(p+X*u+s*Y*v+Z*w)
    poly(xy,[(x+u,s*(.49+v)) for u,v in roundrect(-.072,.072,-.145,.145,.012)],.6803,.692,GRAPH,.0015)
    for u in [-.058,.058]:
        for v in [-.131,.131]:fast(q(u,v,.012),Z,.006,WEAR,True,16)
    for e in [-1,1]:
        poly(lambda v,w,u:q(e*.039+u,v,w),[(.066,.012),(.122,.012),(.122,.033),(.111,.042),(.084,.042)],-.006,.006,CAST,.002)
        poly(lambda v,w,u:q(e*.036+u,v,w),[(-.106,.016),(-.077,.016),(-.077,.076),(-.106,.084)],-.009,.009,FORGE,.002)
        rod(q(.05*e,.097,.032),q(.058*e,.097,.032),.012,WEAR,18,.001)
    rod(q(-.05,.097,.032),q(.05,.097,.032),.011,FORGE,24)
    # Working return spring visible behind the tread.
    path=[q(.018*cos(a),-.054+.018*sin(a),.016+a/tau*.0085)for a in lin(0,6*tau,110)]
    tube(path,.0029,WEAR,8)
    rot=Matrix.Rotation(-s*.254,3,'X')
    c=p+.067*Z
    box(c,(.105,.249,.022),GRAPH,.0045,orient=rot)
    box(c+rot@(Z*.011),(.098,.24,.007),FORGE,.002,orient=rot)
    for v in lin(-.109,.109,15):
        k=c+rot@(Z*.016+v*Y)
        box(k,(.097,.0068,.0055),WEAR,.00165,orient=rot)
    for u in [-.049,.049]:
        box(c+rot@(Z*.013+u*X),(.004,.234,.006),FORGE,.0012,orient=rot)
def bellpull():
    part('114 | Bell pull • fairleads and cable')
    # Off-centre pull, with the actuating wire led to the underside of the bell.
    for x,y,z in [(3.676,0,2.750),(2.398,-.372,2.773)]:
        p=V((x,y,z))
        lathe(p,[(0,.012),(.012,.014),(.025,.012),(.033,.021),(.035,.026),(.04,.026)],BRASS,Z,28)
        for s in [-1,1]:
            box(p+V((0,.012*s,-.015)),(.018,.004,.038),BRONZE,.0018)
            fast(p+V((0,.014*s,-.024)),s*Y,.004,GOLD,True)
        lathe(p-.024*Z,[(-.009,.021),(-.006,.021),(-.003,.017),(.003,.017),(.006,.021),(.009,.021)],BRASS,Y,32)
        rod(p-.024*Z-.015*Y,p-.024*Z+.015*Y,.005,WEAR,18)
    curve=bez([(3.676,0,2.744),(3.361,-.09,2.703),(2.641,-.3,2.717),(2.398,-.372,2.767)],48)
    curve+= [(2.398+.018*cos(t),-.372,2.749+.018*sin(t))for t in lin(pi/2,pi,12)[1:]]
    curve.append((2.38,-.372,2.28))
    tube(curve,.0039,CORD,12)
    for k in range(3):
        tube([(2.38+.0025*cos(t+tau*k/3),-.372+.0025*sin(t+tau*k/3),2.748-t/(tau*26)*.467)for t in lin(0,tau*26,390)],.0021,BRASS,6)
    p=V((2.38,-.372,2.289))
    lathe(p,[(0,.006),(.004,.008),(.028,.008),(.033,.012),(.039,.012),(.047,.009),(.053,.007)],BRASS,-Z,32)
    for h in [.008,.012,.016]:torus(p-h*Z,.008,.0011,GOLD,Z,24,8)
    N=V((-.66,.75,0)).normalized()
    torus(p-.091*Z,.042,.0056,BRASS,N,52,14)
    ball(p-.048*Z,.008,GOLD,20,12)
def controls():
    well();grip();brake();bellpull()
    for s in [-1,1]:
        treadle(2.442,s,'grip')
        treadle(2.092,s,'brake')

def cards():
    # Two miniature letterpress advertisements in the rear header, in five flat inks.
    # The artwork, type and picture rails are all geometry and remain legible up close.
    for side in [-1,1]:
        part('98 | Letterpress • '+('Bay excursions' if side<0 else 'Sunset baths'))
        def P(u,z,d):return (-2.885+d,side*.242+u,2.97+z)
        poly(P,roundrect(-.232,.232,-.093,.093,.008),-.009,.003,SAPELE,.0015,1)
        rect(P,-.222,.222,-.083,.083,.003,.005,TEAL if side>0 else PAPER,.00055)
        for s in [-1,1]:
            rect(P,-.229,.229,s*.082,s*.09,.002,.011,BRONZE,.0013)
            rect(P,s*.221,s*.228,-.086,.086,.002,.01,BRONZE,.0013)
            rod(P(-.222,s*.082,.009),P(.222,s*.082,.009),.0017,GOLD,12)
            for t in [-1,1]:fast(P(s*.224,t*.085,.011),X,.0031,BRASS,True)
        def line(words,x,y,w,h,m,bold=True):
            lettering(words,lambda u,v,d:P(x+u,y+v,d),w,h,0,.00535,m,.0004,1.05,bold)
        def fig(a,d,m):poly(P,a,.005+d*.00032,.0053+d*.00032,m)
        def sun(x,y,r,d,m):
            lathe(P(x,y,.005+d*.00032),[(0,r),(.0003,r)],m,X,48)
        def bar(a,b,h,t,d,m):fig([(a,h),(b,h),(b,t),(a,t)],d,m)
        if side<0:
            liner(P,-.216,.216,-.076,.076,.00525,.006,.0019,VERM)
            bar(-.208,-.072,-.068,.068,1,SEA)
            sun(-.162,.023,.033,2,SUN)
            fig([(-.208,-.003),(-.185,.002),(-.147,-.02),(-.113,-.009),(-.072,.004),(-.072,-.068),(-.208,-.068)],3,TEAL)
            for u,z,w in [(-.199,-.027,.035),(-.179,-.048,.044),(-.111,-.055,.035),(-.115,-.013,.035),(-.136,-.061,.031),(-.191,-.058,.021)]:
                bar(u,u+w,z,z+.0025,4,SEA)
            fig([(-.194,-.021),(-.096,-.021),(-.108,-.035),(-.172,-.035)],5,VERM)
            bar(-.147,-.144,-.021,.056,6,TEAL)
            fig([(-.141,.051),(-.143,-.015),(-.094,-.015),(-.115,-.001)],6,PAPER)
            fig([(-.15,.038),(-.184,-.015),(-.15,-.015)],6,PAPER)
            fig([(-.146,.056),(-.169,.052),(-.146,.046)],7,VERM)
            line('SAIL THE',.072,.052,.131,.014,TEAL,False)
            line('BAY',.072,.012,.192,.054,VERM)
            line('EXCURSIONS',.072,-.033,.243,.022,TEAL)
            line('FROM THE WHARF',.072,-.059,.178,.011,TEAL,False)
            for s in [-1,1]:bar(.072+s*.075,.072+s*.124,.052,.054,1,VERM)
        else:
            liner(P,-.216,.216,-.076,.076,.00525,.006,.0017,SUN)
            bar(.071,.207,-.068,.068,1,SUN)
            sun(.139,.011,.046,2,VERM)
            for i in range(5):
                z=-.014+i*.005
                bar(.084,.187,z,z+.00145,3,SUN)
            bar(.071,.207,-.068,-.016,4,SEA)
            fig([(.071,-.068),(.071,-.002),(.108,-.004),(.134,-.028),(.158,-.032),(.185,-.068)],5,TEAL)
            fig([(.092,-.005),(.098,.036),(.111,.036),(.117,-.006)],6,PAPER)
            bar(.097,.112,.035,.046,7,TEAL)
            bar(.100,.109,.036,.043,8,PAPER)
            fig([(.092,.045),(.105,.055),(.117,.045)],8,VERM)
            for i in range(3):bar(.173+i*.004,.205,-.026-i*.013,-.024-i*.013,6,PAPER)
            for x,z in [(.148,.049),(.168,.033),(.187,.051)]:
                fig([(x-.012,z+.004),(x-.006,z+.0045),(x,z+.001),(x+.006,z+.0045),(x+.012,z+.004),(x+.005,z+.002),(x,z-.003),(x-.006,z+.002)],7,TEAL)
            line('SUNSET',-.068,.036,.244,.043,PAPER)
            line('BATHS',-.068,-.012,.188,.033,SUN)
            line('OCEAN BEACH',-.068,-.052,.204,.015,PAPER,False)
            bar(-.179,.044,-.04,-.038,1,SUN)
    part('99 | Rear • enamel car plate')
    def R(u,z,d):return (-2.866+d,u,2.605+z)
    poly(R,roundrect(-.17,.17,-.041,.041,.015),-.028,.001,BRONZE,.002)
    poly(R,roundrect(-.164,.164,-.036,.036,.012),.0006,.003,LIP,.0009)
    tube([R(u,z,.003)for u,z in roundrect(-.158,.158,-.031,.031,.01)],.001,BRASS,8,True)
    lettering('POWELL  &  HYDE',R,.251,.023,.01,.0032,LET,.00068,1.09,True)
    lettering('CAR   No. 19',R,.108,.012,-.014,.0032,NUM,.00065,1.05,True)
    for u in [-.145,.145]:fast(R(u,0,.003),X,.005,BRASS,True,16)

def export():
    # The 4.2 exporter skips instances with full collection hierarchy enabled.
    # Write its regular instance nodes, then restore the three root groups in packed_glb.
    path=WORK/'assembled.glb'
    for o in bpy.data.objects:
        if o.type!='MESH' or not o.data.uv_layers:continue
        mod=o.modifiers.new('Export tessellation','TRIANGULATE')
        mod.min_vertices=5
        mod.keep_custom_normals=True
    bpy.context.view_layer.update()
    assert bpy.ops.export_scene.gltf(filepath=str(path),export_format='GLB',use_active_scene=True,
        export_animations=False,export_cameras=False,export_lights=False,export_yup=True,
        export_materials='EXPORT',export_texcoords=True,export_normals=True,export_tangents=True,
        export_image_format='AUTO',export_apply=True,export_hierarchy_full_collections=False)=={'FINISHED'}
    packed_glb(path)
    if '--draft' not in sys.argv:path.replace(ROOT/'car.glb')

def supply(src,name):
    current=set(bpy.data.materials)
    with bpy.data.libraries.load(str(ROOT/src),link=False) as (a,b):
        b.collections=[name]
    # Exactly one local copy of each finish with its packed images.
    for m in set(bpy.data.materials)-current:
        if m.name.endswith('.001') and bpy.data.materials.get(m.name[:-4]) in current:
            m.user_remap(bpy.data.materials[m.name[:-4]])
    return b.collections[0]
def save(name,look,focus,distance):
    sc.name='Powell & Hyde • No. 19'+(' • Saloon' if name=='interior' else '')
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type!='VIEW_3D':continue
            sp=area.spaces.active
            sp.lens=50;sp.clip_start=.005;sp.clip_end=500
            sp.region_3d.view_location=focus
            sp.region_3d.view_distance=distance
            sp.region_3d.view_rotation=V(look).to_track_quat('-Z','Y')
            sp.region_3d.view_perspective='PERSP'
            sp.overlay.show_overlays=False
            sp.shading.type='MATERIAL'
            sp.shading.studio_light='studio.exr'
            sp.shading.studiolight_background_alpha=0
    bpy.ops.object.select_all(action='DESELECT')
    bpy.context.view_layer.objects.active=None
    bpy.data.orphans_purge(do_recursive=True)
    bpy.ops.file.pack_all()
    assert all(i.packed_file for i in bpy.data.images if i.type=='IMAGE')
    path=(WORK if '--draft' in sys.argv else ROOT)/(name+'.blend')
    assert bpy.ops.wm.save_as_mainfile(filepath=str(path),compress='--draft' not in sys.argv)=={'FINISHED'}
    info('saved',path)
def deliver():
    plinth()
    bulkhead()
    for s in [-1,1]:settle(s);sashes(s);rails(s)
    clerestory()
    lamps()
    cards()
    controls()
    build()
    assert all(o.type=='MESH' for o in EX.objects)
    if '--draft' not in sys.argv:
        save('interior',(6.5,-5.8,-2.5),(-.1,0,1.75),7.3)
    ext=supply('exterior.blend','Exterior')
    sc.collection.children.link(ext)
    wheels=bpy.data.collections.new('Wheels')
    sc.collection.children.link(wheels)
    truck=supply('wheel_unit.blend','Wheel')
    assert len(truck.all_objects)==1005
    for x,label in [(2.382,'Forward'),(-1.516,'Rear')]:
        instance=bpy.data.objects.new('Wheel • '+label,None)
        wheels.objects.link(instance)
        instance.empty_display_size=.21
        instance.instance_type='COLLECTION'
        instance.instance_collection=truck
        instance.location=(x,0,0)
    bpy.context.view_layer.update()
    save('car',(-10,-16,-6),(.25,.03,1.64),10.6)
    if '--draft' not in sys.argv or '--export' in sys.argv:export()
if __name__=='__main__':deliver()
