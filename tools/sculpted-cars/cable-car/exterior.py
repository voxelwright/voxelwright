"""Powell & Hyde 19 | Exterior coachwork, built in metres with Blender 4.2."""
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
WORK = ROOT / 'exterior_work'
WORK.mkdir(exist_ok=True)
t0=time.time()
def info(*a): print('EXTERIOR', round(time.time()-t0,1), *a,flush=True)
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
EX=bpy.data.collections.new("Exterior")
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
def oak_map():
    w,h=2048,1024
    rng=np.random.default_rng(719)
    v,u=np.mgrid[:h,:w].astype('f')
    u/=w;v/=h
    def per(x,y,xx=u,yy=v):
        a=rng.uniform(-1,1,(y,x)).astype('f')
        xx=xx*x;yy=yy*y
        i,j=xx.astype('i'),yy.astype('i')
        f,g=xx-i,yy-j
        f=f*f*(3-2*f);g=g*g*(3-2*g)
        def col(k,l):return a[(j+l)%y,(i+k)%x]
        return ((1-f)*(col(0,0)*(1-g)+col(0,1)*g) + f*(col(1,0)*(1-g)+col(1,1)*g)).astype('f')
    wv=v+.015*per(3,6)+.0055*per(7,7)+.0018*per(17,16)+.00068*per(35,28)
    knots=np.zeros_like(wv)
    for i in range(9):
        a,b=rng.uniform(.05,.95,2)
        dx=(u-a)/rng.uniform(.02,.05)
        dy=(wv-b)/rng.uniform(.016,.036)
        q=dx*dx+dy*dy
        wv+=.021*dy*np.exp(-q*.68)
        knots+=(np.exp(-q*12)*.38+.2*np.exp(-q*.86)*np.sin(18*np.sqrt(q+.03)))
    slow=per(2,13,u,wv%1)
    ph=(wv+slow*.0045+.00125*per(8,63,u,wv%1))*tau*96
    grain=(.5+.5*np.sin(ph))**6
    end=.5*per(8,380,u,wv%1)+.5*per(35,490,u,wv%1)
    micro=per(110,715,u,wv%1)
    pores=np.clip((-micro-.45)*4.6,0,1)
    pattern=.58+.125*slow+.108*per(5,28,u,wv%1)-.145*grain+.062*np.sin(ph*.44)+.21*end+.084*micro-.19*pores+.052*per(2,135,u,wv%1)+.032*rng.normal(size=wv.shape)-knots
    return np.clip(pattern,0,1).astype('f')
def make_normals(f):
    # Fibre relief scaled by the physical span of the U and V directions.
    h,w=f.shape
    nx=(np.roll(f,1,1)-np.roll(f,-1,1))*(.00023*w/(2*2.73))
    ny=(np.roll(f,1,0)-np.roll(f,-1,0))*(.00023*h/(2*.675))
    inv=1/np.sqrt(nx*nx+ny*ny+1)
    n=np.ones((h,w,4),'f')
    n[:,:,0]=.5+.5*nx*inv
    n[:,:,1]=.5+.5*ny*inv
    n[:,:,2]=.5+.5*inv
    im=bpy.data.images.new('Timber pores • normal.png',width=w,height=h,alpha=False,float_buffer=False)
    im.colorspace_settings.name='Non-Color'
    im.pixels.foreach_set(n.ravel())
    im.file_format='PNG'
    im.update();im.pack()
    return im
def timber(name,dark,light,hx,rough=.285):
    global fibres
    m=material(name,hx,0,rough,.36,.18)
    woodmats.add(m)
    def cc(q):return np.array([int(q[i:i+2],16)/255 for i in (0,2,4)],'f')
    c1,c2=cc(dark),cc(light)
    h,w=fibres.shape
    im=bpy.data.images.new(name+'.png',width=w,height=h,alpha=False,float_buffer=False)
    im.colorspace_settings.name='sRGB'
    ar=np.ones((h,w,4),'f')
    ar[:,:,:3]=c1+(c2-c1)*fibres[:,:,None]
    im.pixels.foreach_set(ar.ravel())
    im.file_format='PNG'
    im.update();im.pack()
    n=m.node_tree.nodes;link=m.node_tree.links.new
    tex=n.new('ShaderNodeTexImage');tex.image=im;tex.location=(-830,310)
    p=n.get('Principled BSDF')
    link(tex.outputs['Color'],p.inputs['Base Color'])
    normals=n.new('ShaderNodeTexImage');normals.image=relief;normals.location=(-830,-120)
    tangent=n.new('ShaderNodeNormalMap');tangent.location=(-397,-135)
    tangent.uv_map='UVMap'
    link(normals.outputs['Color'],tangent.inputs['Color']);link(tangent.outputs['Normal'],p.inputs['Normal'])
    return m
info('making varnished timber maps')
fibres=oak_map()
relief=make_normals(fibres)
OAK=timber('01 · Golden white oak','743006','FFAA44','BE7028')
CEDAR=timber('02 · Spanish cedar','501B03','CE7624','914514')
SAPELE=timber('03 · Quartered mahogany','381105','9C4B1D','68290F')
TEAK=timber('04 · Oiled teak','431A07','B67237','85502B',.355)
del fibres
RED=temper(material('05 · Oxblood coach enamel','711921',.08,.255,.46,.165),395,.00010,.13)
LIP=material('06 · Claret mouldings','591019',.13,.24,.43,.145)
SCARLET=material('07 · Vermilion edge','8F2224',.12,.245,.50,.165)
SIGN=material('08 · Destination board','5A141A',.02,.408,.105,.285)
SIGN.node_tree.nodes.get('Principled BSDF').inputs['Specular IOR Level'].default_value=.205
CREAM=material('09 · Warm ivory','EED9B3',.035,.30,.26,.16)
BONE=material('10 · Antique white trim','F7E7C5',.025,.265,.25,.20)
SOFF=material('11 · Canopy buff','D3B986',.015,.345,.23,.22)
ZINC=temper(material('12 · Satin zinc roof','BDB9AF',.34,.47,.10,.38),340,.00023,.22)
PEWTER=temper(material('13 · Terne plate','A7A6A1',.43,.435,.11,.36),405,.0002,.21)
SEAM=material('14 · Standing seam','C3C0BA',.57,.37,.15,.25)
WASHER=material('14a · Oxidised seam margins','77746E',.59,.42,.12,.29)
IRON=temper(material('15 · Wrought iron','22232A',.61,.305,.19,.20),475,.00020,.23)
BLACK=material('16 · Japanned foot plates','17151A',.58,.345,.22,.19)
STEEL=material('17 · Blued hardware','494545',.75,.30,.17,.21)
BRASS=material('18 · Spun brass','F1AC4D',.91,.21,.28,.15)
GOLD=material('19 · Polished brass beads','FFD175',.92,.175,.20,.145)
BRONZE=material('20 · Burnished bronze','A76323',.81,.255,.28,.21)
GILT=material('21 · Coach lining gold leaf','F9B826',.50,.28,.26,.20)
NUM=material('22 · Gilded numerals','F9C761',.44,.275,.28,.19)
LET=material('23 · Pale gold signwriting','FFE4A7',.20,.34,.24,.18)
PATINA=material('24 · Deep bronze','54300F',.73,.325,.23,.18)
SHADOW=material('25 · Joint shadow','24140C',.04,.50)
BED=material('26 · Glazing putty','453525',.14,.41)
GLASS=material('27 · Drawn window glass','E0E9E4',.012,.030,.14,.055,1,1.49,.79)
SMOKE=material('28 · Celadon clerestory glass','819485',.028,.086,.132,.095,.80,1.47,.963)
LENS=material('29 · Pressed flint glass','F7FCFF',.008,.034,.30,.038,.995,1.52,.98)
MIRROR=material('30 · Silvered reflector','DFE1DD',.84,.205,.36,.1)
PORC=material('31 · Porcelain','EBE5D7',0,.235,.5,.135)
info('maps packed')
# One mesh per named, editable assembly. Each separate piece retains its own UV run.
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
            self.uv[f0]=(len(faces),axis,d[0],d[1],off)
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
            for start,(cnt,a,l,h,off) in q.uv.items():
                for ii in range(start,start+cnt):
                    face=me.polygons[ii]
                    across=abs(face.normal[a])>.84
                    for li in face.loop_indices:
                        p=me.vertices[me.loops[li].vertex_index].co
                        uv.data[li].uv=(off[0]+(p[h]*1.75 if across else p[a])/2.73,off[1]+(p[l]+(p[h]*.91 if not across else 0))/.675)
        bm=bmesh.new();bm.from_mesh(me)
        # Retessellate planar serifs after positioning at final float precision.
        if 'signwriting' in label:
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
# Lower frame. The only parts below the main sills are the outside corner steps.
FLOOR=.680
CAB0,CAB1=-3.035,.480
NOSE=4.056
CW=1.005
def fx(y):return NOSE-.199*y*y
def front(u,v,d):return (fx(u)+d,u,v)
def back(u,v,d):return (-4.039+.069*u*u-d,u,v)
def left(s):return 'Port' if s>0 else 'Starboard'
def deck():
    part('10 | Platform • laminated structural floor')
    slab(-3.057,3.872,-.995,.995,.596,.659,SHADOW,.004)
    slab(CAB0,CAB1,-.994,.994,.656,.666,TEAK,.002,0)
    # The stem is rounded in plan. A separate timber nosing closes each corner.
    def noseboard(i,j,k):
        y=blend(-.974,.974,i)
        return (blend(3.841,fx(y)-.016,j),y,.596+k*.064)
    grid(noseboard,56,1,TEAK,0,0)
    for s in [-1,1]:
        slab(.468,3.846,s*.944,s*1.084,.587,.660,SHADOW,.004)
        slab(-3.03,.473,s*.888,s*.997,.582,.636,LIP,.004)
        slab(-3.036,3.79,s*.834,s*.901,.579,.631,BLACK,.005)
    part('11 | Open platform • oak plank runs')
    def plankrun(x0,x1,n,lo,hi,rot=False):
        for i in range(n):
            a=blend(x0,x1,i/n)+.0008
            c=blend(x0,x1,(i+1)/n)-.0008
            if rot:slab(lo,hi,a,c,.658,FLOOR,TEAK,.0016,0)
            else:slab(a,c,lo,hi,.658,FLOOR,TEAK,.0016,1)
            for t in [lo+.033,hi-.033]:
                p=(t,(a+c)*.5,FLOOR) if rot else ((a+c)*.5,t,FLOOR)
                fast(p,Z,.0061,BRASS,True)
    plankrun(.474,1.764,15,-1.065,1.065)
    plankrun(-1.064,1.064,21,1.764,2.747,True)
    plankrun(2.747,3.85,13,-1.065,1.065)
    for y in lin(-.75,.75,16):
        z=.660
        xend=fx(y)-.035
        if xend>3.855:slab(3.843,xend,y-.047,y+.047,.658,.679,TEAK,.0013,0)
    for x in [1.764,2.747]:
        slab(x-.002,x+.002,-1.064,1.064,.677,.681,BRONZE,.0008)
    for y in lin(-1.012,1.012,20):
        fast((2.2555,y,FLOOR),Z,.0055,BRASS,True)
    for s in [-1,1]:
        part('12 | '+left(s)+' • running board and bolt line')
        box((2.158,s*1.05,.627),(3.403,.105,.105),OAK,.009,0)
        box((2.159,s*1.073,.679),(3.411,.047,.010),OAK,.004,0)
        box((2.164,s*1.095,.670),(3.398,.012,.011),BRASS,.003)
        for i,x in enumerate(lin(.548,3.774,14)):
            p=(x,s*1.102,.624)
            fast(p,s*Y,.0119,BRONZE,True,16)
            torus(p,.0126,.0017,GOLD,s*Y,16,6)
        part('13 | '+left(s)+' • bow boarding tread')
        tread=roundrect(3.704,4.108,.788,1.144,.107)
        poly(xy,[(x,s*y)for x,y in tread],.458,.541,OAK,.009,1)
        tube([(x,s*y,.48)for x,y in tread],.0032,BRONZE,8,True)
        for x in [3.762,3.867]:
            box((x,s*.965,.555),(.078,.142,.09),BLACK,.006)
            for y in [.918,1.01]:
                nut((x,s*y,.46),-Z,.013,IRON)
        for x,y in [(4.022,.907),(4.022,1.037),(3.945,1.096),(3.838,1.096)]:
            fast((x,s*y,.541),Z,.0085,BRASS,True)
    part('14 | Rear platform • curved oak sole')
    def rearboard(i,j,k):
        u=blend(-1.008,1.008,i)
        return (blend(-3.036,-4.075+.104*u*u,j),u,.581+.079*k)
    grid(rearboard,52,1,TEAK,.004,1)
    for i in range(22):
        a=blend(-1.005,1.005,i/22)+.0007
        c=blend(-1.005,1.005,(i+1)/22)-.0007
        grid(lambda t,h,k:(blend(-3.028,-4.07+.104*blend(a,c,t)**2,h),blend(a,c,t),.658+.022*k),2,1,TEAK,.0013,0)
        for x in [-3.135,-3.575,-3.904]:
            fast((x,(a+c)*.5,FLOOR),Z,.0057,BRASS,True)
    for s in [-1,1]:
        box((-3.503,s*.992,.625),(.954,.082,.104),OAK,.006,0)
        box((-3.494,s*1.021,.670),(.934,.017,.011),BRASS,.003)
        for x in lin(-3.893,-3.104,5):fast((x,s*1.033,.621),s*Y,.01,BRONZE,True)
    band(back,-1.014,1.014,.575,.682,-.037,.045,OAK,.005,64,1)
    band(back,-.938,.938,.609,.695,.04,.053,RED,.003,60,1)
    band(back,-.928,.928,.675,.690,.051,.057,BRONZE,.002,56,1)
    part('15 | Rear platform • lower step and straps')
    poly(xy,roundrect(-4.148,-3.894,-1.129,1.129,.086),.453,.538,OAK,.008,1)
    for s in [-1,1]:
        box((-4.003,s*.805,.546),(.192,.068,.129),BLACK,.006)
        box((-4.149,s*.805,.520),(.016,.067,.156),STEEL,.004)
        for z in [.473,.572]:nut((-4.158,s*.805,z),-X,.0105,STEEL)
        for y in [.45,.86,1.016]:
            fast((-4.089,s*y,.538),Z,.0085,BRASS,True)
    for y in lin(-.868,.868,11):fast(back(y,.632,.053),-X,.0063,BRONZE,True)
    info('platform specified')

# The two pairs of open benches leave a full-width well for the grip equipment.
def seat_section(s,a,c,station):
    mid=(a+c)/2;L=c-a
    title='2'+str(station)+' | '+left(s)+' '+('forward' if station==1 else 'after')+' bench'
    part(title+' • panelled chest')
    def volume(x1,x2,v1,v2,z1,z2,m,b=.003,grain=0):
        slab(x1,x2,s*v1,s*v2,z1,z2,m,b,grain)
    volume(a+.018,c-.018,.277,.697,.69,1.063,SAPELE,.006)
    volume(a+.006,c-.006,.267,.715,.6795,.755,CEDAR,.004)
    volume(a+.005,c-.005,.258,.718,1.001,1.078,CEDAR,.005)
    for x in [a+.033,c-.033]:
        volume(x-.027,x+.027,.264,.72,.698,1.055,CEDAR,.004,2)
        volume(x-.029,x+.029,.26,.724,.683,.745,OAK,.003)
    for q,d in [(.697,1),(.277,-1)]:
        volume(a+.054,c-.054,q,q+d*.009,.756,1.004,CEDAR,.0025)
        volume(a+.074,c-.074,q+d*.009,q+d*.014,.777,.984,CEDAR,.002)
        for z in [.76,.997]:
            volume(a+.046,c-.046,q+d*.001,q+d*.022,z-.006,z+.006,OAK,.0024)
        for x in [a+.064,c-.064]:
            volume(x-.006,x+.006,q+d*.002,q+d*.021,.764,.997,OAK,.002,2)
    for x,e in [(a,-1),(c,1)]:
        volume(x-e*.014,x-e*.002,.303,.677,.757,1.004,CEDAR,.002,1)
        for z in [.767,.99]:
            volume(x-e*.006,x+e*.004,.297,.68,z-.008,z+.008,OAK,.002,1)
        for v in [.309,.67]:
            volume(x-e*.006,x+e*.004,v-.007,v+.007,.763,.992,OAK,.002,2)
    # Slats pass around the seat roll and the lumbar cove, then lean back to the cap.
    part(title+' • rolled ash ends')
    profile=[(.716,1.073),(.732,1.081),(.741,1.098),(.741,1.108),(.734,1.120),(.72,1.128),
             (.654,1.127),(.578,1.118),(.509,1.112),(.439,1.111),(.383,1.116),(.349,1.127),
             (.329,1.148),(.316,1.183),(.298,1.263),(.276,1.38),(.252,1.484),
             (.244,1.499),(.233,1.508),(.212,1.508),(.201,1.499),(.190,1.481),
             (.191,1.447),(.21,1.38),(.238,1.243),(.258,1.109),(.259,1.058),(.70,1.05)]
    for x in [a+.012,c-.012]:
        poly(yz,[(s*q,z) for q,z in profile],x-.012,x+.012,OAK,.0035,2)
    for x in [a+.048,mid,c-.048]:
        # Concealed oak brackets under the seat, exposed from the central passage.
        poly(yz,[(s*q,z)for q,z in [(.192,1.478),(.227,1.478),(.328,1.063),(.256,1.047)]],
             x-.022,x+.022,CEDAR,.0035,2)
    part(title+' • seat slats')
    def slat(A,B,thick,k,outer=False):
        d=V(B)-V(A);unit=d.normalized()
        N=V((unit.y,-unit.x))
        A=V(A)+unit*.00135;B=V(B)-unit*.00135
        if outer:
            profile=[(.672,1.123),(.707,1.128),(.721,1.127),(.736,1.12),(.744,1.108),
                     (.743,1.09),(.733,1.077),(.721,1.072),(.7,1.072),(.694,1.091),(.672,1.093)]
        else:profile=[A,B,B-N*thick,A-N*thick]
        poly(yz,[(s*q,z) for q,z in profile],a+.023,c-.023,OAK,.0031,0)
        for xx in [a+.049,c-.049]:
            q,z=(A+B)*.5+N*.0003
            axis=V((0,s*N.x,N.y))
            fast((xx,s*q,z),axis,.0077,BRASS,True,16)
    curve=[(.728,1.129),(.672,1.123),(.616,1.117),(.56,1.112),(.504,1.108),(.448,1.108),
           (.392,1.112),(.35,1.125),(.329,1.149),(.315,1.195),(.305,1.244),(.296,1.293),
           (.286,1.342),(.275,1.391),(.264,1.441),(.253,1.487)]
    for i,(A,B) in enumerate(zip(curve,curve[1:])):
        slat(A,B,.027,i,i==0)
    cap=[(.256,1.482),(.277,1.48),(.275,1.493),(.26,1.506),(.245,1.512),(.225,1.513),(.207,1.507),(.195,1.496),(.193,1.477),(.228,1.47)]
    poly(yz,[(s*y,z)for y,z in cap],a+.011,c-.011,OAK,.0033,0)
    for x in [a+.053,c-.053]:
        fast((x,s*.234,1.512),Z,.007,BRASS,True)
def seats():
    for s in [-1,1]:
        seat_section(s,2.776,3.769,1)
        seat_section(s,.524,1.735,2)
    info('benches specified')

# Type is tessellated before it is wrapped over the cambered boards.
fonts={}
def lettering(text,P,width,height,z,depth,m,thick=.003,tracking=1.08,bold=False):
    key='LiberationSerif-Bold' if bold else 'NotoSerif-Medium'
    if key not in fonts:
        path='/usr/share/fonts/'+('liberation'if bold else 'noto')+'/'+key+'.ttf'
        fonts[key]=bpy.data.fonts.load(path)
    curve=bpy.data.curves.new('Letterpress','FONT')
    curve.body=text;curve.font=fonts[key];curve.size=1
    curve.align_x='CENTER';curve.align_y='CENTER'
    curve.resolution_u=9;curve.space_character=tracking
    curve.extrude=.006;curve.bevel_depth=.00165;curve.bevel_resolution=2
    temp=bpy.data.objects.new('Letterpress',curve)
    sc.collection.objects.link(temp)
    bpy.context.view_layer.update()
    me=bpy.data.meshes.new_from_object(temp.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    bm=bmesh.new();bm.from_mesh(me)
    bmesh.ops.remove_doubles(bm,verts=list(bm.verts),dist=.000003)
    bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
    if P == front or (text == '19' and abs(width-.271)<.0001):
        # Subdivide only the curved inscriptions along the bow and stern.
        # No glyph has a long flat chord standing out from the panel below.
        pmin=min(v.co.x for v in bm.verts)
        pmax=max(v.co.x for v in bm.verts)
        fs=[f for f in bm.faces if len(f.verts)==3]
        es=[e for e in bm.edges if all(len(q.verts)==3 for q in e.link_faces)]
        bmesh.ops.beautify_fill(bm,faces=fs,edges=es,method='AREA')
        cuts=math.ceil(width/.014)
        for i in range(1,cuts):
            xpos=blend(pmin,pmax,(i+.0189)/cuts)
            bmesh.ops.bisect_plane(bm,geom=list(bm.verts)+list(bm.edges)+list(bm.faces),
                                   plane_co=(xpos,0,0),plane_no=(1,0,0),dist=3.5e-6)
        bmesh.ops.remove_doubles(bm,verts=list(bm.verts),dist=.000006)
    bm.to_mesh(me);bm.free()
    points=[tuple(p.co) for p in me.vertices]
    x0,y0,z0=np.min(points,axis=0)
    x1,y1,z1=np.max(points,axis=0)
    coords=[]
    for u,v,q in points:
        x=width*((u-x0)/(x1-x0)-.5)
        y=height*((v-y0)/(y1-y0)-.5)+(z(x)if callable(z)else z)
        t=depth+thick*(q-z0)/(z1-z0)
        coords.append(P(x,y,t))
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
def sash(title,P,a,c,base,crown,rise,rail,cap,post=.047,header=.062,depth=.089,grain=0):
    mid=(a+c)/2
    def top(x):return arch(x,mid,crown,rise,(c-a)/2)
    part(title+' • arch and stiles')
    band(P,a,c,top,cap,-depth,.0004,CREAM,.0017,22,grain)
    band(P,a,c,lambda x:top(x)-header,top,-depth+.002,.009,CEDAR,.0032,24,grain)
    band(P,a+.004,c-.004,lambda x:top(x)-.013,lambda x:top(x)-.002,.008,.013,SAPELE,.0012,22,grain)
    band(P,a+post*.65,c-post*.65,lambda x:top(x)-header-.012,lambda x:top(x)-header+.004,-depth+.013,.002,SAPELE,.002,24,grain)
    for e in [-1,1]:
        u=a if e==-1 else c
        u1=u-e*post
        band(P,min(u,u1),max(u,u1),base,lambda x:top(x)-header+.002,-depth+.003,.008,CEDAR,.0022,3,2)
        rect(P,u1,u1-e*.010,base+.034,top(u1)-header,-depth+.012,-.012,SAPELE,.0019,2)
        rect(P,u1-e*.009,u1-e*.014,base+.06,top(u1)-header-.008,-.048,-.022,BED,.0014)
        rect(P,u+(-e)*.004,u+(-e)*.011,base+.002,top(u)-header+.002,.007,.010,SAPELE,.0011,2)
    part(title+' • ovolo sill')
    rect(P,a+post,c-post,base,base+.073,-depth+.004,.008,CEDAR,.0028,grain)
    rect(P,a+.002,c-.002,base-.009,base+.012,-depth,.017,SAPELE,.003,grain)
    rect(P,a+post-.002,c-post+.002,base+.068,base+.084,-depth+.014,.009,OAK,.0024,grain)
    rect(P,a+post+.008,c-post-.008,base+.079,base+.088,-.049,-.019,BED,.0011)
    if rail:
        rect(P,a+post-.002,c-post+.002,rail-.019,rail+.018,-depth+.01,-.002,CEDAR,.0032,grain)
        rect(P,a+post-.002,c-post+.002,rail-.022,rail-.013,-.020,.003,SAPELE,.002,grain)
        rect(P,a+post+.003,c-post-.003,rail+.011,rail+.020,-.022,.001,OAK,.0018,grain)
    part(title+' • glass')
    ga=a+post+.008;gc=c-post-.008
    if rail:
        rect(P,ga,gc,base+.082,rail-.016,-.046,-.041,GLASS,.00055)
        band(P,ga,gc,rail+.015,lambda x:top(x)-header-.009,-.049,-.044,GLASS,.0005,24)
    else:
        band(P,ga,gc,base+.082,lambda x:top(x)-header-.009,-.046,-.041,GLASS,.0005,24)
def side_panels(s):
    name=left(s)
    P=side(s,CW);a,c=CAB0,CAB1
    u=(a+c)*.5
    part('30 | '+name+' • lower coach side')
    rect(P,a,c,.621,1.438,-.098,0,RED,.005,0)
    rect(P,a-.004,c+.004,.566,.691,-.125,.017,LIP,.005,0)
    rect(P,a+.001,c-.001,.684,.697,-.014,.018,RED,.0023)
    rect(P,a+.004,c-.004,1.415,1.449,-.096,.016,LIP,.004)
    rect(P,a+.009,c-.009,1.435,1.455,-.016,.014,SCARLET,.003)
    for x in [a+.019,c-.019]:
        rect(P,x-.019,x+.019,.690,1.434,-.010,.010,LIP,.0035,2)
        rect(P,x-.012,x+.012,.57,.68,-.016,.019,LIP,.003)
    part('31 | '+name+' • double gold coach line')
    liner(P,a+.081,c-.081,.746,1.380,.00032,.048,.0098)
    liner(P,a+.115,c-.115,.780,1.346,.00032,.045,.0062)
    part('32 | '+name+' • fleet number')
    lettering('19',lambda x,z,d:P(u-s*x,z,d),.329,.240,1.066,.00062,NUM,.0038,1.01,True)
    part('33 | '+name+' • window belt')
    rect(P,a,c,1.448,1.557,-.101,.002,CREAM,.003)
    rect(P,a+.002,c-.002,1.530,1.55,-.035,.007,BONE,.0022)
    rect(P,a,c,2.550,2.679,-.107,.002,CREAM,.003)
    rect(P,a-.006,c+.006,2.566,2.587,-.034,.026,BONE,.004)
    rect(P,a-.006,c+.006,2.585,2.617,-.034,.033,SOFF,.004)
    rect(P,a-.012,c+.012,2.614,2.64,-.075,.063,BONE,.004)
    centers=lin(a+.051,c-.051,4)
    for i,x in enumerate(centers):
        w=.053 if i in [0,4]else .047
        x0,x1=x-w,x+w
        rect(P,x0,x1,1.452,2.558,-.102,.003,CREAM,.002,2)
        rect(P,x0+.004,x0+.012,1.462,2.531,-.002,.0055,BONE,.0013)
        rect(P,x1-.012,x1-.004,1.462,2.531,-.002,.0055,BONE,.0013)
        if i in [0,4]:
            for z in [1.524,2.501]:fast(P(x,z,.003),s*Y,.0057,BRONZE,True)
    for i in range(4):
        x0=centers[i]+(.051 if i==0 else .046)
        x1=centers[i+1]-(.051 if i==3 else .046)
        sash('34 | '+name+' window '+str(4-i),P,x0,x1,1.549,2.496,.096,2.161,2.556,post=.046,header=.065)
    info(name,'windows')

# Fixed bulkheads. The central forward opening is left open for the later cabin work.
def end_panels():
    P=end(1,CAB1)
    part('35 | Front bulkhead • open central passage')
    band(P,-.975,.975,2.53,lambda u:mainroof(CAB1,u)-.049,-.099,.001,CREAM,.0015,42,1)
    rect(P,-.473,.473,2.492,2.566,-.105,.021,CEDAR,.003,1)
    rect(P,-.477,.477,2.551,2.578,-.083,.028,SAPELE,.003,1)
    band(P,-.452,.452,lambda y:arch(y,0,2.526,.115,.452),2.555,-.108,.016,CEDAR,.002,24,1)
    rect(P,-.41,.41,.665,.686,-.102,.057,BRASS,.002,1)
    for s in [-1,1]:
        label='35 | '+left(s)+' • partition'
        part(label+' panel')
        a,c=sorted([s*.441,s*.971])
        rect(P,a,c,.672,1.483,-.094,.003,RED,.003)
        rect(P,a,c,.669,.744,-.101,.013,LIP,.003)
        rect(P,a,c,1.46,1.557,-.098,.009,CEDAR,.0027)
        rect(P,s*.40,s*.474,.683,2.536,-.109,.019,CEDAR,.004,2)
        rect(P,s*.398,s*.414,.692,2.495,-.076,.025,SAPELE,.0025,2)
        rect(P,s*.924,s*.997,1.44,2.551,-.098,.004,CREAM,.002,2)
        rect(P,s*.926,s*1.002,.68,1.446,-.095,.009,LIP,.003,2)
        rect(P,s*.977,s*.992,.754,1.375,.008,.011,GILT,.0009)
        for z in [.754,1.375]:
            fast(P(s*.9845,z,.011),X,.0105,GOLD,False,16)
        liner(P,a+.046,c-.046,.795,1.415,.0035,.022,.0065)
        x0,x1=sorted([s*.473,s*.934])
        sash(label,P,x0,x1,1.517,2.492,.070,2.172,2.537,.032,.048,.085,1)
        part(label+' fittings')
        for z in [.773,1.42,2.4]:
            fast(P(s*.432,z,.019),X,.0065,BRASS,True)
        # Recessed leading edge of the pocket door.
        poly(P,roundrect(s*.437-.021,s*.437+.021,1.393,1.592,.019,8),.018,.023,BRASS,.0011)
        poly(P,roundrect(s*.437-.012,s*.437+.012,1.411,1.574,.011,7),.022,.024,PATINA,.0006)
    # Rear vestibule. Two large glazed leaves flanked by tall narrow arched lights.
    P=end(-1,-CAB0)
    part('36 | Rear • transom and double door jamb')
    band(P,-.992,.992,2.517,lambda u:mainroof(CAB0,u)-.051,-.097,.004,CREAM,.002,48,1)
    rect(P,-.626,.626,2.477,2.577,-.103,.021,SAPELE,.003,1)
    rect(P,-.616,.616,2.47,2.516,-.055,.025,CEDAR,.003,1)
    rect(P,-.604,.604,.665,.694,-.092,.092,BRASS,.003,1)
    rect(P,-.586,.586,.690,.715,-.05,.032,SAPELE,.002)
    for s in [-1,1]:
        label='36 | '+left(s)+' • rear'
        part(label+' corner post')
        a,c=sorted([.607*s,1.001*s])
        rect(P,a,c,.655,1.46,-.101,.004,RED,.0025)
        rect(P,a,c,.664,.734,-.106,.013,LIP,.003)
        rect(P,a,c,1.427,1.553,-.089,.004,CREAM,.002)
        rect(P,a,c,1.422,1.453,-.094,.017,LIP,.0032)
        rect(P,s*.588,s*.694,1.455,2.536,-.096,.003,CREAM,.002,2)
        rect(P,s*.897,s*1.005,1.455,2.536,-.094,.003,CREAM,.002,2)
        rect(P,s*.551,s*.621,.69,2.539,-.100,.019,CEDAR,.004,2)
        rect(P,s*.575,s*.595,.709,2.482,-.025,.024,SAPELE,.002,2)
        rect(P,s*.597,s*.616,.695,2.475,.012,.022,OAK,.0015,2)
        x0,x1=sorted([s*.685,s*.905])
        sash(label+' quarter-light',P,x0,x1,1.513,2.425,.063,0,2.535,.025,.035,.079,1)
        a,c=sorted([s*.004,s*.56])
        part(label+' door')
        rect(P,a,c,.699,1.539,-.084,-.020,SAPELE,.003,2)
        rect(P,a,c,.71,.777,-.083,.000,CEDAR,.003,1)
        rect(P,a,c,1.45,1.554,-.075,.001,CEDAR,.003,1)
        rect(P,a,c,2.364,2.478,-.077,.000,CEDAR,.003,1)
        for u in [a+.033,c-.033]:
            rect(P,u-.033,u+.033,.704,2.48,-.078,.0055,CEDAR,.0035,2)
            rect(P,u-.027,u-.020,.722,2.464,.005,.008,SAPELE,.0011,2)
        tablet(P,a+.063,c-.063,.774,1.455,-.048,-.009,CEDAR,.028,2)
        rect(P,a+.061,c-.061,1.542,1.567,-.057,.004,OAK,.003,1)
        rect(P,a+.061,c-.061,2.355,2.382,-.057,.007,SAPELE,.003)
        for u in [a+.072,c-.072]:
            rect(P,u-.009,u+.009,1.563,2.368,-.057,.000,SAPELE,.002,2)
            rect(P,u-.011,u+.011,1.562,2.365,-.051,-.023,BED,.0015,2)
        part(label+' door glass')
        rect(P,a+.078,c-.078,1.562,2.362,-.043,-.038,GLASS,.0007)
        part(label+' door furniture')
        u=.057*s
        poly(P,roundrect(u-.023,u+.023,1.535,1.768,.021,8),.004,.013,BRONZE,.002)
        path=chain(arc(.03,1.577,.030,.030,-pi/2,0),[(.06,1.577),(.06,1.726)],arc(.03,1.726,.03,.03,0,pi/2))
        tube([P(u,z,t)for t,z in [(.01,1.547)]+path+[(.01,1.756)]],.012,GOLD,16)
        for z in [1.548,1.754]:
            lathe(P(u,z,.008),[(0,.021),(.006,.021),(.009,.017),(.013,.012)],BRASS,-X,20)
        for z in [.82,1.414,2.432]:
            lathe(P(s*.024,z,.007),[(0,.013),(.005,.013),(.009,.01)],BRASS,-X,18)
        fast(P(u,1.477,.006),-X,.009,BRASS,True)
        for z in [.807,1.421,2.40]:
            rect(P,s*.527,s*.585,z-.029,z+.029,.002,.011,BRONZE,.0015)
            lathe(P(s*.557,z,.014),[(-.037,.009),(.037,.009)],BRASS,Z,14,.001)
            for y in [.537,.576]:fast(P(s*y,z,.011),-X,.0051,GOLD,True)
    part('36 | Rear • meeting rail and lock')
    rect(P,-.006,.006,.709,2.485,-.062,-.004,SHADOW,.001)
    for z in [1.35,1.423]:
        rect(P,-.053,.053,z-.013,z+.013,.004,.020,IRON,.003)
        for u in [-.041,.041]:fast(P(u,z,.020),-X,.0072,STEEL,True)
    info('vestibule joinery')

# The bow curves in plan as well as elevation. All paint lines follow both surfaces.
def dash(y): return 1.372-.122*y*y
def bow():
    part('40 | Bow • curved splashboard')
    band(front,-.993,.993,.625,dash,-.089,0,RED,.003,70,1)
    band(front,-1.007,1.007,.558,.676,-.118,.018,LIP,.006,76,1)
    band(front,-1.003,1.003,.659,.682,-.024,.022,RED,.003,74,1)
    band(front,-1.003,1.003,lambda y:dash(y)-.017,lambda y:dash(y)+.021,-.102,.018,LIP,.004,74,1)
    band(front,-.998,.998,lambda y:dash(y)+.012,lambda y:dash(y)+.026,-.095,.011,SCARLET,.004,74,1)
    for s in [-1,1]:
        band(front,s*.953,s*.999,.668,lambda y:dash(y)+.015,-.111,.006,LIP,.004,4,2)
        for z in [.741,1.175]:
            fast(front(s*.978,z,.005),V((1,s*.41,0)),.011,BRASS,True,16)
        # Vertical gold details visible in profile on the two end returns.
        p=side(s,1.001)
        rect(p,3.777,3.86,.676,1.268,-.019,.005,LIP,.0024)
        rect(p,3.814,3.823,.746,1.218,.004,.006,GILT,.0007)
        for z in [.746,1.218]:
            fast(p(3.8185,z,.006),s*Y,.009,GOLD,False)
    for y in lin(-.871,.871,9):
        fast(front(y,.607,.018),V((1,.398*y,0)),.0075,BRONZE,True)
    part('41 | Bow • hand-lined panels')
    liner(front,-.904,.904,.708,lambda u:dash(u)-.052,.00042,.020,.0105,curved=True)
    liner(front,-.878,.878,.733,lambda u:dash(u)-.079,.00042,.017,.0059,curved=True)
    part('42 | Bow • number 19')
    lettering('19',front,.286,.176,.841,.00068,NUM,.0038,.98,True)
    part('43 | Bow • timber lining')
    band(front,-.921,.921,.678,lambda y:dash(y)+.008,-.099,-.088,CEDAR,.0013,66,1)
    for a,c in [(-.888,-.352),(-.294,.294),(.352,.888)]:
        band(front,a,c,.726,lambda y:dash(y)-.044,-.107,-.095,CEDAR,.002,20,2)
        band(front,a+.027,c-.027,.756,lambda y:dash(y)-.074,-.116,-.105,CEDAR,.003,20,2)
        for z in [lambda y:.757,lambda y:dash(y)-.073]:
            tube([front(y,z(y),-.111)for y in lin(a+.026,c-.026,24)],.003,SAPELE,8)
        for y in [a+.026,c-.026]:
            rod(front(y,.756,-.111),front(y,dash(y)-.073,-.111),.0031,SAPELE,8)
    band(front,-.93,.93,lambda y:dash(y)-.03,lambda y:dash(y)+.017,-.125,-.067,CEDAR,.0045,65,1)
    band(front,-.929,.929,lambda y:dash(y)+.009,lambda y:dash(y)+.028,-.119,-.008,OAK,.0045,63,1)
    part('44 | Bow • open lights and posts')
    for s in [-1,1]:
        a,c=sorted([s*.882,s*.992])
        band(front,a,c,lambda u:dash(u)+.019,lambda u:mainroof(fx(u),u)-.034,-.111,.011,CREAM,.0038,6,2)
        a,c=sorted([s*.90,s*.915])
        band(front,a,c,lambda u:dash(u)+.023,lambda u:mainroof(fx(u),u)-.057,-.041,.015,BONE,.0018,2,2)
        a,c=sorted([s*.294,s*.366])
        band(front,a,c,lambda u:dash(u)+.018,lambda u:mainroof(fx(u),u)-.113,-.119,.015,CEDAR,.004,5,2)
        for u in [s*.301,s*.358]:
            band(front,u-.004,u+.004,dash(u)+.034,2.494,-.013,.017,SAPELE,.0019,1,2)
        for y in [s*.33,s*.933]:
            for z in [dash(y)+.091,2.448-.13*y*y]:
                fast(front(y,z,.016),V((1,.398*y,0)),.0054,BRONZE,True)
    def top(y):return mainroof(fx(y),y)-.049
    band(front,-.89,.89,lambda u:top(u)-.088,top,-.106,-.002,CREAM,.0014,52,1)
    for a,c in [(-.894,-.365),(-.295,.295),(.365,.894)]:
        mid=(a+c)/2
        def line(y):return arch(y,mid,2.495,.056,(c-a)/2)-.103*y*y
        band(front,a,c,lambda y:line(y)+.051,top,-.108,.005,CREAM,.0015,32,1)
        band(front,a,c,line,lambda u:line(u)+.065,-.102,.011,CEDAR,.003,27,1)
        band(front,a,c,lambda u:line(u)-.007,lambda u:line(u)+.008,-.115,.004,SAPELE,.002,25,1)
        for q in [a,c-.022]:
            band(front,q,q+.022,lambda y:dash(y)+.02,line,-.105,.003,CEDAR,.002,2,2)
    for a,c in [(-.881,-.370),(-.296,.296),(.37,.881)]:
        band(front,a,c,lambda y:dash(y)+.020,lambda y:dash(y)+.054,-.093,-.011,CEDAR,.003,18,1)
    part('45 | Bow • arched destination board')
    def ht(y):return 2.745-.135*y*y
    def lo(y):return ht(y)-.199
    band(front,-.839,.839,lo,ht,-.011,.043,SIGN,.0062,56,1)
    band(front,-.843,.843,lambda y:lo(y)-.002,lambda y:lo(y)+.012,-.018,.047,LIP,.0026,56,1)
    liner(front,-.814,.814,lambda y:lo(y)+.021,lambda y:ht(y)-.018,.04324,.014,.0038,GILT,True)
    for y in [-.809,.809]:
        for h in [.024,.174]:fast(front(y,lo(y)+h,.043),V((1,.398*y,0)),.0078,GOLD,True,16)
    part('45 | Bow • destination lettering')
    lettering('POWELL  &  HYDE',front,1.345,.100,lambda y:ht(y)-.0995,.0436,LET,.0035,1.16)
    info('bow specified')

def headlight():
    part('46 | Headlamp • brass case and hinges')
    z=1.104
    C=V((NOSE-.008,0,z))
    def turn(profile,m,n=72,closed=False):lathe(C,profile,m,X,n,closed=closed)
    turn([(-.005,.138),(.002,.146),(.012,.151),(.023,.151),(.029,.143),(.031,.138)],LIP)
    turn([(.017,.139),(.019,.148),(.023,.152),(.032,.153),(.039,.149),(.046,.146),(.081,.144),(.092,.148),
          (.104,.148),(.113,.144),(.116,.137),(.114,.125),(.101,.118),(.063,.119),(.026,.103),(.015,.102)],BRASS,96,True)
    for d,R,r,m in [(.026,.151,.0044,GOLD),(.04,.148,.002,PATINA),(.096,.147,.004,GOLD),(.115,.133,.004,GOLD),
                    (.109,.122,.0036,BRONZE),(.106,.119,.0028,PATINA)]:
        torus(C+X*d,R,r,m,X,80,10)
    for i in range(4):
        a=pi*i/2;axis=V((0,sin(a),cos(a)));p=C+axis*.144+X*.072
        lathe(p,[(0,.014),(.007,.014),(.016,.011),(.019,.006)],GOLD,axis,20)
        fast(C+X*.116+axis*.136,X,.0053,BRONZE,True,14)
    lathe((NOSE+.059,0,z+.147),[(0,.013),(.013,.013),(.018,.009),(.022,.009)],BRASS,Z,24)
    torus((NOSE+.059,0,z+.19),.024,.0047,GOLD,X,40,10)
    part('46 | Headlamp • spun reflector')
    turn([(.034+.057*t*t,.005+.116*t) for t in lin(0,1,24)]+[(.098,.124),(.026,.122),(.023,.005)],MIRROR,88,True)
    turn([(.030,.021),(.043,.020),(.047,.017),(.063,.016)],PORC,48)
    ball(C+X*.064,.016,PORC,32,16,X,1.44)
    lathe(C+X*.078,[(.002,.005),(.006,.005)],STEEL,X,16)
    part('46 | Headlamp • fluted lens')
    def prism(i,j,k):
        y=.119*math.sin(pi*(i-.5)*.994)
        z1=(j*2-1)*math.sqrt(.119**2-y*y)
        q=(y*y+z1*z1)/.119**2
        pitch=.00755
        d=(math.cos(tau*y/pitch)+1)*.5
        face=.124-.025*q+.00105*d
        rear=.118-.025*q-.00123*d**.75
        return (C.x+(face if k else rear),y,z+z1)
    grid(prism,332,32,LENS)
# Turned brass, with square cast shoes, collar beads and bracketed capitals.
POSTS=[3.676,2.824,1.972,1.120]
PY0=1.028
def knuckle(C,z,r,m=BRASS):
    f=r/.025
    rings=[(-.053,.025),(-.050,.030),(-.046,.032),(-.040,.032),(-.038,.029),(-.031,.030),(-.024,.036),(-.013,.0405),
           (0,.042),(.013,.0405),(.024,.036),(.031,.030),(.038,.029),(.040,.032),(.046,.032),(.050,.030),(.053,.025)]
    lathe(C,[(z+h*f,rad*f)for h,rad in rings],m,Z,32)
    for h in [-.043,.043]:torus(V(C)+Z*(z+h*f),.031*f,.0021*f,GOLD,Z,32,8)
def pillar(x,s):
    C=V((x,s*PY0,0))
    def tx(d):return C+Z*d
    box(tx(.695),(.122,.126,.030),BLACK,.004)
    box(tx(.711),(.114,.12,.005),BRONZE,.001)
    for u in [-.046,.046]:
        for v in [-.048,.048]:
            nut(tx(.713)+X*u+Y*v,Z,.0076,STEEL)
    lathe(C,[(.712,.054),(.716,.055),(.721,.054),(.728,.049),(.735,.047),(.74,.044),(.789,.044),(.795,.043),
             (.801,.038),(.809,.032),(.819,.029),(.822,.031),(.826,.033),(.833,.033),(.838,.030),(.842,.025)],BRASS,Z,40)
    for z,r in [(.723,.051),(.739,.045),(.789,.043),(.832,.031)]:
        torus(tx(z),r,.0026,GOLD,Z,36,8)
    rod(tx(.834),tx(2.520),.0265,BRASS,48)
    for z in [1.292,2.086]:knuckle(C,z,.0266)
    knuckle(C,2.498,.0251)
    lathe(C,[(2.539,.0240),(2.545,.029),(2.549,.036),(2.555,.037),(2.631,.037),(2.638,.045),(2.643,.051),
             (2.650,.056),(2.654,.056)],BRASS,Z,40)
    for a in [pi/4+i*pi/2 for i in range(4)]:
        q=V((cos(a),sin(a),0));per=Z.cross(q)
        profile=[(.031,2.55),(.037,2.55),(.042,2.56),(.043,2.585),(.046,2.60),(.055,2.617),(.066,2.629),
                 (.085,2.639),(.087,2.652),(.031,2.652)]
        poly(lambda u,z,t:tuple(C+q*u+per*t+Z*z),profile,-.005,.005,BRONZE,.0015)
    for a in [0,pi*.5,pi,pi*1.5]:
        q=V((cos(a),sin(a),0))
        for z in [2.572,2.623]:fast(tx(z)+q*.037,q,.00795,GOLD,True)
    box(tx(2.653),(.158,.128,.019),BRONZE,.0035)
    for u in [-.062,.062]:
        for v in [-.047,.047]:
            fast(tx(2.644)+X*u+Y*v,-Z,.009,GOLD)
def grab(C,N,z0,z1,reach=.102,r=.013,buttons=True):
    # A forged U-return projects in the direction N from the two escutcheons.
    C=V(C);N=V(N).normalized()
    rad=min(.051,reach*.62)
    values=[(.009,z0)]+arc(reach-rad,z0+rad,rad,rad,-pi/2,0,11)+arc(reach-rad,z1-rad,rad,rad,0,pi/2,11)+[(.009,z1)]
    tube([C+N*h+Z*z for h,z in values],r,BRASS,20)
    if buttons:
        knuckle(C+reach*N,z0+.160,r*1.08)
        knuckle(C+reach*N,z1-.091,r*.9)
    for z in [z0,z1]:
        p=C+Z*z
        lathe(p,[(-.003,.027),(.003,.029),(.007,.028),(.012,.022),(.014,.017),(.021,.016)],BRASS,N,24)
        torus(p+N*.006,.026,.0022,GOLD,N,24,8)
        for v in [-.020,.020]:
            fast(p+Z*v+N*.008,N,.0038,BRONZE,True,10)
def poles():
    for s in [1,-1]:
        for j,x in enumerate(POSTS):
            part('50 | '+left(s)+' • stanchion '+str(j+1))
            pillar(x,s)
        part('51 | '+left(s)+' • return handrails')
        grab((3.821,s*.991,0),s*Y,1.348,2.141,.079,.014)
        for x,d in [(CAB1,1),(CAB0,-1)]:
            N=V((d*.85,s*.53,0)).normalized()
            grab((x+.001*d,s*.988,0),N,1.176,2.058,.108,.014)
            # Base plates sit across the corner reveal.
            for z in [1.176,2.058]:
                box((x-.006*d,s*.985,z),(.044,.044,.060),LIP if z<1.4 else CREAM,.006)
    info('brasswork specified')

# Rolled sheet roof with a true opening into the clerestory over the enclosed saloon.
# a, w, r, exponent, crown function, straight run to front and rear corners
LOW=(4.191,RW,.675,2.3,mainroof)
HIGH=(3.352,.729,.292,4.0,upperroof)
def tip_y(shape,x,inset=0):
    a,w,r,k,_=shape
    f=clamp((abs(x)-a+r)/(r-inset))
    return (w-inset)*max(0,1-f**k)**(1/k)
def tip_x(shape,y,inset=0):
    a,w,r,k,_=shape
    f=clamp(abs(y)/(w-inset))
    return a-r+(r-inset)*max(0,1-f**k)**(1/k)
def circuit(shape,inset=0,zoff=0,N=64,step=58):
    a,w,r,k,fn=shape
    ring=[]
    for e in [1,-1]:
        for t in lin(-pi/2,pi/2,N)[:-1]:
            x=e*((a-r)+(r-inset)*(0 if abs(cos(t))<1.e-7 else abs(cos(t))**(2/k)))
            y=e*(w-inset)*sgnroot(sin(t),2/k)
            ring.append((x,y,fn(x,y)+zoff))
        for x in lin(e*(a-r),-e*(a-r),step)[:-1]:
            y=e*(w-inset)
            ring.append((x,y,fn(x,y)+zoff))
    return ring
def rolled(shape,profile,m):
    rings=[circuit(shape,i,z)for i,z in profile]
    loft(rings,m,loop=True)
def crown(shape,inset,delta,height,m):
    a,w,r,k,fn=shape
    # Straight, cambered middle strips and compound end sections. Vertical cut faces
    # make the central opening usable by the cabin pass without a hidden roof under it.
    def strip(a1,a2,y0,y1,nu,nv):
        def skin(i,j,h):
            x=blend(a1,a2,i);y=blend(y0,y1,j)
            return x,y,fn(x,y)+delta-height*h
        grid(skin,nu,nv,m)
    if shape==LOW:
        for s in [-1,1]:strip(-2.936,.374,s*.567,s*(w-inset),15,28)
        strip(-a+r,-2.936,-w+inset,w-inset,8,80)
        strip(.374,a-r,-w+inset,w-inset,26,80)
    else:strip(-a+r,a-r,-w+inset,w-inset,23,66)
    for e in [-1,1]:
        def endcap(i,j,h):
            # The very corners are hidden inside the rolled fascia.
            y=(w-inset)*sin((j-.5)*pi)*.99988
            x=e*blend(a-r,tip_x(shape,y,inset),i)
            return x,y,fn(x,y)+delta-height*h
        grid(endcap,18,84,m)
def roof_edge(shape):
    low=shape==LOW
    line='60 | Canopy' if low else '61 | Clerestory roof'
    part(line+' • sheet skin')
    crown(shape,.0245,0,.010,ZINC if low else PEWTER)
    part(line+' • inner liner')
    crown(shape,.032,-.009,.052 if low else .038,CREAM if low else SOFF)
    part(line+' • rolled fascia')
    rolled(shape,[(.033,-.005),(.025,-.004),(.018,-.007),(.008,-.010),(.003,-.015),(.000,-.021),(.000,-.030),(.003,-.036),
                  (.011,-.042),(.024,-.045),(.040,-.044),(.048,-.04),(.048,-.016)],LIP)
    rolled(shape,[(.029,-.011),(.015,-.012),(.006,-.016),(.001,-.021),(.001,-.025),(.003,-.026),(.027,-.023)],SCARLET)
    rolled(shape,[(.036,-.003),(.029,-.001),(.023,-.002),(.019,-.005),(.018,-.010),(.027,-.012),(.036,-.009)],SEAM)
    rolled(shape,[(.015,-.041),(.009,-.043),(.009,-.047),(.011,-.050),(.017,-.051),(.04,-.05),(.048,-.04)],BRASS if low else BRONZE)
    dz=.066 if low else .055
    rolled(shape,[(.023,-.045),(.021,-.052),(.025,-dz+.003),(.032,-dz),(.051,-dz),(.056,-dz+.004),(.059,-.041)],BONE)
    if low:
        rolled(shape,[(.075,-.059),(.081,-.064),(.085,-.069),(.09,-.071),(.098,-.07),(.102,-.058)],SOFF)
def above(fn,x,y,d):
    return x,y,fn(x,y)+d
def roof_normal(fn,x,y):
    return V((fn(x-.001,y)-fn(x+.001,y),fn(x,y-.001)-fn(x,y+.001),.002)).normalized()
def plate_rivet(p,n,r):
    # Dark oxidised annulus under the bright low-domed head.
    lathe(p,[(-.00035,r*1.26),(.00065,r*1.26),(.001,r*1.13)],WASHER,n,14)
    fast(V(p)+n*.00086,n,r,SEAM,False,14)
def roof_seams():
    part('62 | Main roof • lap joints')
    for x in [-3.51,-2.584,-1.554,-.424,.565,1.588,2.619,3.518]:
        for s in [-1,1]:
            y0=.604 if abs(x)<3.1 else .0
            y1=tip_y(LOW,x,.037)
            path=[above(mainroof,x,s*t,.00015) for t in lin(y0,y1,32)]
            tube([V(p)-Z*.0025 for p in path],.00535,WASHER,8)
            tube(path,.00355,SEAM,10)
            for y in [y1-.025,y0+.025]:
                for u in [x-.017,x+.017]:
                    plate_rivet(above(mainroof,u,s*y,0),roof_normal(mainroof,u,s*y),.0069)
    for s in [-1,1]:
        tube([above(mainroof,t*s,0,.0001)for t in lin(3.138,4.157,36)],.0037,SEAM,10)
    for shape,num,nstep,spacing in [(LOW,80,44,4),(HIGH,72,64,3)]:
        part(('62 | Main roof'if shape==LOW else '63 | Clerestory')+' • margin fasteners')
        pts=circuit(shape,.057,.00005,num,nstep)
        for i,p in enumerate(pts):
            x,y,z=p
            if i%(num+nstep)<num:
                if i%(num+nstep)%spacing:continue
            elif i%2:continue
            plate_rivet(p,roof_normal(shape[-1],x,y),.0081)
    part('63 | Clerestory • raised joints')
    tube(circuit(HIGH,.147,-.0029,56,26),.0054,WASHER,10,True)
    tube(circuit(HIGH,.147,.00085,56,26),.00315,SEAM,10,True)
    tube([above(upperroof,x,0,.0016)for x in lin(-3.32,3.32,104)],.0034,SEAM,12)
    for x in [-2.143,-1.065,0,1.065,2.143]:
        tube([above(upperroof,x,y,-.0004)for y in lin(-.69,.69,48)],.00215,SEAM,8)
    for x in lin(-3.209,3.209,34):
        for y in [.013,-.013]:
            fast(above(upperroof,x,y,0),Z,.0059,SEAM,False,10)
    for s in [-1,1]:
        for x in lin(-3.006,3.006,29):
            plate_rivet(above(upperroof,x,.569*s,0),roof_normal(upperroof,x,.569*s),.0066)

def monitor():
    w=.620;L=3.151
    for s in [-1,1]:
        P=side(s,w)
        part('64 | '+left(s)+' • clerestory framing')
        rect(P,-L,L,2.861,2.910,-.059,.007,CREAM,.0032,0)
        rect(P,-L-.006,L+.006,2.872,2.889,-.018,.026,BONE,.003)
        rect(P,-L-.007,L+.007,2.865,2.874,-.031,.031,BRONZE,.002)
        rect(P,-L-.002,L+.002,3.107,3.16,-.056,.009,CREAM,.0032)
        rect(P,-L-.012,L+.012,3.126,3.151,-.014,.027,SOFF,.004)
        rect(P,-L-.013,L+.013,3.14,3.158,-.021,.046,BONE,.0035)
        centers=lin(-3.114,3.114,6)
        for u in centers:
            rect(P,u-.039,u+.039,2.876,3.147,-.061,.012,CREAM,.0032,2)
            rect(P,u-.031,u+.031,2.89,3.136,.011,.014,BONE,.001)
            for z in [2.891,3.127]:fast(P(u,z,.014),s*Y,.0049,BRASS)
        for a,c in zip(centers,centers[1:]):
            a+=.038;c-=.038;m=(a+c)*.5
            for z in [2.915,3.106]:
                rect(P,a,c,z-.009,z+.009,-.046,.000,BONE,.0018)
                rect(P,a,c,z-.003,z+.003,.000,.003,BRONZE,.001)
            for x in [a+.006,c-.006,m]:
                rect(P,x-.010,x+.010,2.915,3.106,-.045,.001,BONE,.0013,2)
                rect(P,x-.008,x-.005,2.927,3.096,-.001,.002,BRONZE,.0007,2)
        part('65 | '+left(s)+' • clerestory glazing')
        for a,c in zip(centers,centers[1:]):
            for x0,x1 in [(a+.048,(a+c)/2-.006),((a+c)/2+.006,c-.048)]:
                rect(P,x0,x1,2.919,3.102,-.031,-.026,SMOKE,.0006)
        P=end(s,L)
        part('66 | '+('Front' if s>0 else 'Rear')+' • clerestory end')
        def low(y):return mainroof(L,y)
        def high(y):return upperroof(L,y)-.046
        band(P,-w,w,lambda u:low(u)-.008,lambda u:low(u)+.050,-.056,.006,CREAM,.003,48,1)
        band(P,-w,w,lambda u:low(u)+.013,lambda u:low(u)+.028,-.015,.022,BONE,.003,46,1)
        band(P,-w,w,lambda u:high(u)-.042,lambda u:high(u)+.004,-.056,.009,CREAM,.002,46,1)
        band(P,-w-.015,w+.015,lambda u:high(u)-.026,high,-.017,.030,SOFF,.003,46,1)
        for y,t in [(-.57,.05),(0,.025),(.57,.05)]:
            band(P,y-t,y+t,low,high,-.059,.012,CREAM,.0027,6,2)
        for d in [-1,1]:
            a,c=sorted([d*.022,d*.524])
            band(P,a,c,lambda u:low(u)+.044,lambda u:low(u)+.055,-.031,.005,BRONZE,.002,18)
            band(P,a,c,lambda u:high(u)-.052,lambda u:high(u)-.040,-.031,.005,BRONZE,.002,18)
            band(P,a,c,lambda u:low(u)+.050,lambda u:high(u)-.046,-.036,-.031,SMOKE,.0006,24)
            for q in [a,c]:
                band(P,q-.005,q+.005,lambda u:low(u)+.046,lambda u:high(u)-.045,-.038,.007,BONE,.0017,2)
        part('67 | '+left(s)+' • clerestory reveal')
        box((-1.279,s*.573,2.837),(3.341,.042,.055),CREAM,.004)
        box((-1.280,s*.568,2.817),(3.351,.052,.019),BONE,.0032)
    info('clerestory specified')

# Paired enamel route boards on individual brackets.
def route_boards():
    for s in [1,-1]:
        name=left(s)
        part('68 | '+name+' • destination board')
        y0=1.131
        z0=mainroof(0,y0)-.002
        def P(u,v,d):return (-s*u,s*(y0-v*.155+d),z0+v+.155*d)
        def outline(w,h,offset):
            r=.125-offset
            return arc(w-.019,.019+offset,.019,.019,-pi/2,0,8)+arc(w-r,h-r,r,r,0,pi/2,20)+arc(-w+r,h-r,r,r,pi/2,pi,20)+arc(-w+.019,.019+offset,.019,.019,pi,pi*1.5,8)
        poly(P,outline(2.516,.211,0),-.038,.003,LIP,.0026)
        poly(P,outline(2.51,.207,.005),.002,.007,SIGN,.0023)
        tube([P(x,y,.0073)for x,y in outline(2.506,.203,.009)],.00335,BRONZE,10,True)
        tube([P(x,y,.0001)for x,y in outline(2.516,.211,.0)],.0030,SCARLET,10,True)
        for sign in [-1,1]:
            for u,v in [(2.470,.041),(2.424,.173)]:
                fast(P(sign*u,v,.008),V((0,s,.155)),.0126,GOLD,True,20)
            for x in [.492,1.533,2.423]:
                q=x*sign
                poly(yz,[(s*y,z)for y,z in [(.97,mainroof(x,.97)-.016),(1.115,z0-.008),(1.074,z0+.151),(1.056,z0+.141),(1.042,z0+.078),(.979,z0+.056)]],q-.014,q+.014,BRONZE,.002)
                box((q,s*1.033,mainroof(q,1.033)+.001),(.084,.126,.011),BRONZE,.002,None,Matrix.Rotation(-s*.38,3,'X'))
                for t in [-.03,.03]:
                    fast((q+t,s*.994,mainroof(q,.994)+.007),Z,.0069,BRASS,True)
        part('69 | '+name+' • signwriting')
        lettering('POWELL  -  HYDE  -  FISHERMAN’S  WHARF',P,4.520,.120,.109,.0074,LET,.0037,1.105)
def bell():
    part('70 | Bell • skirt and mounting plate')
    x=3.702;h=mainroof(x,0)
    c=V((x,0,h))
    # Canted pad levels the bell at the falling crown.
    lathe(c,[(-.012,.084),(.007,.085),(.013,.076),(.016,.072)],PATINA,roof_normal(mainroof,x,0),48)
    lathe(c,[(.003,.071),(.013,.077),(.021,.077),(.026,.074),(.032,.068),(.037,.064),(.041,.046),
             (.045,.043),(.048,.031),(.056,.026),(.059,.022),(.095,.022),(.097,.026),(.108,.026)],BRASS,Z,72)
    for z,r in [(.022,.076),(.038,.059),(.050,.027),(.09,.022)]:
        torus(c+Z*z,r,.0026,GOLD,Z,64,10)
    for a in lin(.24,.24+tau,6)[:-1]:
        nut(c+V((cos(a)*.054,sin(a)*.054,.036)),Z,.0062,BRONZE)
    part('70 | Bell • cast bronze')
    # Hollow mouth with the darker inside face just visible below the roll.
    prof=[(.103,.103),(.106,.107),(.112,.107),(.117,.105),(.120,.100),(.124,.093),(.132,.085),(.141,.079),
          (.154,.074),(.168,.070),(.184,.067),(.201,.065),(.213,.064),(.223,.061),(.231,.056),
          (.237,.049),(.241,.039),(.243,.027),(.244,.014),(.223,.014),(.221,.038),(.211,.046),
          (.194,.049),(.17,.053),(.146,.06),(.129,.071),(.116,.082),(.105,.088)]
    lathe(c,prof,BRASS,Z,96,closed=True)
    for z,r in [(.106,.104),(.117,.100),(.236,.049)]:
        torus(c+Z*z,r,.0030,GOLD,Z,88,10)
    rod(c+Z*.09,c+Z*.249,.0127,BRONZE,28)
    lathe(c,[(.243,.02),(.247,.021),(.254,.015),(.256,.012)],BRONZE,Z,40)
    ball(c+Z*.268,.020,GOLD,36,20,Z,1.04)
    ball(c+V((.032,0,.099)),.019,PATINA,24,14)
    info('bell and routes')

# Exposed coachbuilder's framing on the two open canopies only.
def canopies():
    part('71 | Open canopy • bent rafters')
    for j,x in enumerate([.631,1.120,1.546,1.972,2.398,2.824,3.25,3.676,-3.135,-3.535,-3.926]):
        P=end(1,x)
        def under(y):return mainroof(x,y)-.060
        thick=.047 if x in POSTS or x<0 else .029
        w=(1.050 if x>-3.7 else .882)
        band(P,-w,w,lambda y:under(y)-thick,lambda y:under(y)+.006,-.021,.021,CREAM,.0023,40,1)
        band(P,-w,w,lambda y:under(y)-thick-.008,lambda y:under(y)-thick+.005,-.026,.026,BONE,.0023,40,1)
        if x in POSTS or x<0:
            for s in [-1,1]:
                for y in [.412,.811]:
                    fast(P(s*y,under(y)-thick-.008,0),-roof_normal(mainroof,x,s*y),.006,BRASS,True)
    part('72 | Open canopy • tongued soffit')
    for y in lin(-1.0,1.0,21):
        for a,c in [(.465,min(3.98,fx(y)-.024)),(-tip_x(LOW,y,.096),-3.021)]:
            tube([above(mainroof,x,y,-.0606)for x in lin(a,c,28)],.00145,SOFF,8)
    for y in [-.563,.563]:
        for a,c in [(.47,3.928),(-3.954,-3.032)]:
            tube([above(mainroof,x,y,-.0609)for x in lin(a,c,28)],.0055,BONE,10)
    for s in [-1,1]:
        part('73 | '+left(s)+' • cantrail')
        def plank(x,y):return mainroof(x,y)-.06
        P=side(s,PY0)
        band(P,.457,3.833,2.624,lambda x:plank(x,PY0)+.012,-.038,.035,CREAM,.003,42)
        rect(P,.469,3.841,2.611,2.631,-.039,.037,BONE,.0024)
        for x in POSTS:
            # Split brackets pass the square top plate and form a shallow ogee.
            for d in [-1,1]:
                pts=[(.019,2.532),(.034,2.53),(.041,2.536),(.045,2.563),(.054,2.584),(.07,2.597),
                     (.088,2.604),(.121,2.611),(.153,2.612),(.157,2.628),(.022,2.632)]
                poly(P,[(x+d*u,z)for u,z in pts],-.018,.022,BRONZE,.0015)
                for u,z in [(.032,2.552),(.085,2.616)]:
                    fast(P(x+d*u,z,.022),s*Y,.0067,GOLD,True)
                pts=[(.012,2.56),(.047,2.552),(.068,2.559),(.075,2.575),(.087,2.591),
                     (.109,2.607),(.146,2.61),(.17,2.616),(.165,2.633),(.012,2.634)]
                poly(P,[(x+d*u,z)for u,z in pts],-.042,-.017,CREAM,.002)
        part('74 | '+left(s)+' • rear cantilever')
        P=side(s,.862)
        def top(x):return mainroof(x,.862)-.055
        band(P,-3.969,-3.008,lambda x:2.566+.069*(1-((x+3.494)/.49)**2),top,-.030,.035,CREAM,.0027,24)
        band(P,-3.947,-3.021,lambda x:2.56+.070*(1-((x+3.494)/.49)**2),
             lambda x:2.578+.07*(1-((x+3.494)/.49)**2),-.031,.039,BONE,.0023,26)
    part('75 | Rear canopy • curved transom')
    P=end(-1,3.912)
    band(P,-.891,.891,lambda y:2.749-.184*y*y,lambda y:mainroof(-3.915,y)-.056,-.034,.030,CREAM,.003,42)
    band(P,-.891,.891,lambda y:2.733-.184*y*y,lambda y:2.75-.184*y*y,-.038,.033,BONE,.003,42)
    fast(P(0,2.767,.031),-X,.009,BRASS,True)
    info('canopy ribs')

# Rear balcony. The two halves have separate frames and a paired centre latch.
def veranda():
    part('80 | Rear apron • kick plate')
    band(back,-.796,.796,.679,1.052,-.058,.013,LIP,.0048,60,1)
    band(back,-.777,.777,.703,1.039,.012,.018,RED,.0024,58,1)
    band(back,-.795,.795,.682,.708,-.016,.024,SCARLET,.003,60,1)
    liner(back,-.751,.751,.731,1.014,.0183,.017,.0085,GILT,True)
    liner(back,-.730,.730,.751,.994,.01835,.017,.0049,GILT,True)
    part('80 | Rear apron • number 19')
    lettering('19',lambda u,v,d:back(-u,v,d),.271,.183,.873,.019,NUM,.0038,.98,True)
    part('81 | Balcony • curved handrail')
    def rail(w,z,r,m,d):
        tube([back(y,z,d)for y in lin(-w,w,62)],r,m,18)
    rail(.932,1.630,.016,IRON,-.040)
    rail(.937,1.642,.013,BRONZE,-.040)
    rail(.917,1.646,.0095,OAK,-.042)
    rail(.850,1.526,.012,IRON,-.009)
    rail(.833,1.059,.011,IRON,-.007)
    for s in [-1,1]:
        part('82 | '+left(s)+' • corner newel')
        C=V((-3.943,s*.939,0))
        box(C+Z*1.146,(.105,.070,.933),LIP,.0068)
        box(C+Z*1.157-X*.049,(.011,.051,.810),RED,.0025)
        box(C+Z*.770,(.121,.085,.166),LIP,.005)
        box(C+Z*1.630,(.112,.098,.037),SCARLET,.007)
        lathe(C,[(1.645,.030),(1.652,.031),(1.655,.025),(1.659,.018),(1.674,.013)],BRONZE,Z,28)
        lathe(C,[(1.666,.011),(1.68,.017),(1.701,.019),(1.719,.016),(1.738,.006),(1.742,.003)],BRASS,Z,28)
        part('83 | '+left(s)+' • rear iron pillar')
        y=s*.844
        C=V(back(y,0,-.050))
        def turn(seq,m,n=28):lathe(C,seq,m,Z,n)
        turn([(.679,.039),(.692,.04),(.699,.037),(.706,.030),(.714,.029),(.729,.023),(.786,.023),
              (.792,.022),(.799,.029),(.806,.031),(.819,.031),(.83,.024),(.838,.020),(.85,.018)],BRASS)
        turn([(.834,.017),(.84,.024),(.848,.025),(.858,.020),(.866,.018),(1.5,.017),(1.521,.018),
              (1.534,.020),(1.590,.019),(1.603,.025),(1.614,.031),(1.628,.032),(1.641,.030),(1.652,.023),
              (1.667,.023),(1.672,.018),(1.687,.014),(2.524,.014),(2.53,.018),(2.568,.020),(2.576,.028),
              (2.582,.029),(2.60,.032),(2.614,.033)],IRON,32)
        for z in [.819,1.525]:knuckle(C,z,.0164,BRASS)
        for z in [.704,.845,1.492,1.56,1.647,1.757,2.510,2.560]:
            torus(C+Z*z,.02 if z<1.7 else .016,.0031,GOLD if z in [.704,1.56] else STEEL,Z,24,8)
        for h in [1.06,1.526]:
            rod(C+Z*h,V(back(y,h,.001)),.014,IRON,16)
        for u in [s*.074,s*.289,s*.575,s*.787]:
            base=V(back(u,1.524,-.009))
            p=V(back(u,1.637,-.039));d=p-base;L=d.length
            lathe(base,[(0,.013),(.016,.013),(.023,.009),(L-.022,.009),(L-.017,.014),(L,.014)],IRON,d,16)
            ball(base+d*.52,.0132,STEEL,16,10)
        # A second handhold between the canopy pillar and the corner post.
        # It sweeps aft so the step into the rear platform stays unobstructed.
        grab((C.x-.007,y,0),-X,1.532,2.033,.086,.0115,False)
        part('84 | '+left(s)+' • gate frame')
        for u in [.026,.081,.581,.795]:
            r=.0104 if u!=.581 else .0073
            rod(back(u*s,1.050,-.008),back(u*s,1.526,-.008),r,IRON,16)
            for h in [1.064,1.516]:
                lathe(back(u*s,h,-.008),[(-.012,r+.004),(.012,r+.004)],STEEL,Z,16,.0015)
                fast(back(u*s,h,.003),-X,.0065,BRONZE,True)
        for z in [1.058,1.526]:
            rod(back(.796*s,z,-.011),back(.844*s,z,-.036),.012,IRON,16)
        for z in [1.112,1.56]:
            box(back(s*.027,z,-.009),(.027,.052,.024),IRON,.004)
            fast(back(s*.032,z,.005),-X,.0065,STEEL,True)
    part('85 | Rear • latch spindle')
    rod(back(0,1.521,-.001),back(0,1.646,-.001),.010,IRON,18)
    for z in [1.118,1.579]:
        band(back,-.049,.049,z-.008,z+.008,-.004,.014,IRON,.0018,6)
        lathe(back(0,z,.013),[(0,.013),(.016,.014),(.02,.010)],STEEL,-X,18)
    info('balcony frame')

def filigree():
    # Full-size drawn scroll templates. Dimensions below are local drawing units.
    # An eight-sided cross section gives the forged strips a pair of highlights.
    mid=1.293
    def drawing(p,s,k=1):
        x,y=p
        return s*(335-x)*.00420,mid+k*(603-y)*.00416
    def ribbon(points,s,k=1,w=.0122,d=.015,depth=-.009,taper=False,tip=False):
        pts=[V(drawing(p,s,k))for p in points]
        rings=[]
        for j,p in enumerate(pts):
            t=(pts[min(j+1,len(pts)-1)]-pts[max(0,j-1)]).normalized()
            f=j/(len(pts)-1)
            half=w*.5*(1-.49*f*f if taper else 1)
            a=V((-t.y,t.x))*half
            rings.append([back(p.x+a.x*u,p.y+a.y*u,depth+d*.5*v)for u,v in
                          [(-.7,-1),(.7,-1),(1,-.72),(1,.72),(.7,1),(-.7,1),(-1,.72),(-1,-.72)]])
        loft(rings,IRON)
        if tip:
            q=pts[-1]
            ball(back(q.x,q.y,depth),.0076,IRON,12,8,-X,1.12)
            fast(back(q.x,q.y,depth+d*.48),-X,.0039,STEEL,False,10)
    def path(start,*triples):
        pts=[start]
        for h1,h2,h3 in triples:
            pts+=bez([pts[-1],h1,h2,h3],14)[1:]
        return pts
    def leaf(a,b,s,k):
        u=V(drawing(a,s,k));v=V(drawing(b,s,k))
        t=(v-u).normalized()
        q=V((-t.y,t.x))
        rings=[]
        for f in lin(0,1,10):
            m=u*(1-f)+v*f+q*.003*sin(pi*f)
            w=.00068+.0087*(sin(pi*f)**.8)
            rings.append([back(m.x+q.x*w*g,m.y+q.y*w*g,.001+h*w*.64)for g,h in [(0,-.7),(.82,-.4),(1,0),(.6,.69),(0,1),(-.6,.69),(-1,0),(-.82,-.4)]])
        loft(rings,IRON)
    for s in [1,-1]:
        part('86 | '+left(s)+' • ironwork • outer scrolls')
        for k in [1,-1]:
            ribbon(path((196,603),((169,605),(151,595),(155,569)),((158,545),(188,545),(189,564)),
                        ((190,578),(171,584),(169,572)),((168,566),(175,564),(176,569))),s,k,.0112,.015,-.009,True,True)
            ribbon(path((194,603),((184,597),(180,585),(176,578))),s,k,.0078,.013,-.007,True)
            ribbon(path((199,603),((211,583),(232,554),(251,551)),((278,547),(292,572),(285,590)),
                        ((278,607),(258,609),(258,594)),((258,587),(268,588),(269,593))),s,k,.0124,.016,-.009,True,True)
            ribbon(path((226,568),((226,550),(220,544),(211,550)),((204,555),(208,566),(213,562))),s,k,.0097,.014,-.009,True,True)
            ribbon(path((246,552),((269,547),(269,573),(257,574)),((250,575),(247,569),(251,566))),s,k,.0085,.013,-.007,True,True)
        for x0,x1 in [(149,198),(198,217)]:
            ribbon([(x0,603),(x1,603)],s,w=.0095)
        for x in [158,196,314]:
            y,z=drawing((x,603),s)
            fast(back(y,z,.000),-X,.0079,BRONZE if x==158 else STEEL,False)
        part('87 | '+left(s)+' • ironwork • inner foliage')
        for k in [1,-1]:
            ribbon(path((315,603),((315,580),(316,547),(291,550)),((276,552),(272,572),(284,580)),
                        ((293,587),(302,579),(297,573)),((293,569),(289,573),(292,576))),s,k,.0093,.014,-.007,True,True)
            ribbon(path((315,595),((300,590),(292,601),(282,589)),((273,578),(249,573),(244,591)),
                        ((239,611),(258,626),(273,628))),s,k,.0096,.014,-.006,True)
            ribbon(path((217,603),((235,591),(247,600),(255,616)),((262,624),(277,625),(283,618)),
                        ((290,610),(283,601),(276,608))),s,k,.0081,.012,-.008,True,True)
            ribbon(path((246,603),((236,588),(230,588),(223,586))),s,k,.0074,.012,-.007,True)
            ribbon(path((269,578),((268,569),(271,566),(274,564))),s,k,.0067,.012,-.006,True)
            for a,b in [((269,574),(266,567)),((268,572),(275,569)),((227,587),(220,584)),((230,588),(226,582)),((231,589),(224,590)),((276,604),(273,597))]:
                leaf(a,b,s,k)
        # Small scrolled terminals on the spandrel above the balusters.
        for x in [158,312]:
            u,z=drawing((x,547),s)
            torus(back(u,z+.026,-.007),.017,.0044,IRON,X,20,8)
            rod(back(u,z,-.007),back(u,z+.013,-.007),.0064,IRON,12)
    info('forged scroll panels')

# The car body carries its own sills and tread hangers. The truck clearances
# stay unobstructed up to the flat bearing surface at 596 mm.
def underframe():
    for s in [-1,1]:
        part('16 | '+left(s)+' • lower sill and truss clips')
        # Stepped sole angle, tucked inboard of the oak nosing.
        slab(-3.805,3.745,s*.878,s*.944,.548,.594,BLACK,.003)
        slab(-3.795,3.760,s*.876,s*.954,.543,.555,IRON,.0022)
        slab(-3.814,3.747,s*.900,s*.954,.581,.599,IRON,.0024)
        for x in [-3.704,-3.28,-2.97,-2.29,-1.60,-.92,-.23,.45,1.12,1.97,2.827,3.596]:
            box((x,s*.952,.568),(.062,.012,.061),STEEL,.003)
            fast((x,s*.958,.565),s*Y,.0105,IRON,True,14)
            nut((x,s*.917,.544),-Z,.0093,STEEL)
        for x in [.531,1.12,1.972,2.824,3.676]:
            prof=[(.886,.540),(.924,.540),(.95,.550),(.982,.565),(1.072,.565),(1.079,.571),(1.079,.584),(.886,.594)]
            poly(yz,[(s*y,z)for y,z in prof],x-.026,x+.026,IRON,.0022)
            nut((x,s*1.035,.565),-Z,.0099,STEEL)
    part('17 | Platform • end bearers and corner plates')
    for x in [-3.848,-3.215,3.687]:
        box((x,0,.565),(.117,1.781,.068),SHADOW,.004,1)
        box((x,0,.533),(.127,1.792,.013),IRON,.0025)
        for s in [-1,1]:
            box((x,s*.833,.551),(.14,.104,.051),BLACK,.0036)
            for y in [.44,.763,.843]:
                nut((x,s*y,.527),-Z,.0114,STEEL)
    for s in [-1,1]:
        box((-3.732,s*.627,.558),(.56,.063,.067),BLACK,.004)
        box((3.806,s*.646,.555),(.257,.046,.082),BLACK,.003)
        for x in [-3.527,-3.884,3.873]:
            nut((x,s*.636,.526 if x<0 else .515),-Z,.014,IRON)
    info('body sills')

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
    prim=[p for mesh in g['meshes']for p in mesh['primitives']]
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
        blobs.extend(data[offset:offset+v['byteLength']])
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
def deliver():
    sc.name='Powell & Hyde • No. 19'
    assert all(o.type=='MESH' and o.users_collection[:]==(EX,) for o in sc.objects)
    assert len(EX.objects)==len(sc.objects)
    assert all(not o.modifiers for o in EX.objects)
    assert len([im for im in bpy.data.images if im.packed_file])==5
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type!='VIEW_3D':continue
            space=area.spaces.active
            space.lens=52
            space.region_3d.view_location=(.29,.03,1.64)
            space.region_3d.view_distance=10.0
            space.region_3d.view_rotation=V((-11,-16,-6)).to_track_quat('-Z','Y')
            space.region_3d.view_perspective='PERSP'
            space.clip_start=.01;space.clip_end=500
            space.overlay.show_overlays=False
            space.shading.type='MATERIAL'
            space.shading.studio_light='studio.exr'
            space.shading.studiolight_background_alpha=0.0
            space.shading.studiolight_intensity=1.0
    bpy.ops.object.select_all(action='DESELECT')
    bpy.context.view_layer.objects.active=None
    bpy.data.orphans_purge(do_recursive=True)
    bpy.ops.file.pack_all()
    blendfile=ROOT/'exterior.blend'
    glbfile=ROOT/'exterior.glb'
    assert bpy.ops.wm.save_as_mainfile(filepath=str(blendfile),compress=True)=={'FINISHED'}
    info('saved packed master')
    for ob in EX.objects:
        if not ob.data.uv_layers:continue
        tri=ob.modifiers.new('Export tessellation','TRIANGULATE')
        tri.keep_custom_normals=True
        tri.min_vertices=5
    path=WORK/'master-export.glb'
    assert bpy.ops.export_scene.gltf(filepath=str(path),export_format='GLB',
          use_active_scene=True,export_animations=False,export_cameras=False,
          export_lights=False,export_yup=True,export_materials='EXPORT',export_texcoords=True,
          export_normals=True,export_tangents=True,export_image_format='AUTO',export_apply=True,
          export_hierarchy_full_collections=True)=={'FINISHED'}
    packed_glb(path)
    path.replace(glbfile)
    info('completed',blendfile,glbfile)
if __name__=='__main__':
    deck()
    seats()
    for s in [1,-1]:side_panels(s)
    end_panels()
    bow()
    headlight()
    poles()
    for shape in [LOW,HIGH]:roof_edge(shape)
    roof_seams()
    monitor()
    route_boards()
    bell()
    canopies()
    veranda()
    filigree()
    underframe()
    build()
    deliver()
