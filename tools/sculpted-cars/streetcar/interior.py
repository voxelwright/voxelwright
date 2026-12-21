"""1051 | saloon, cab, vestibules and assembly. Metres, Blender 4.2.
Run printing.py with Pillow and NumPy first. Pass the same output directory to both scripts.
The developed shell stations and basic surface routines use the same loft as exterior.py.
"""
import bpy, math, os, sys, time, bisect
from math import cos, sin, tan, atan2, pi, sqrt, floor, ceil, exp, hypot
from mathutils import Vector as V, Quaternion, Matrix
from pathlib import Path
from functools import lru_cache

T0=time.perf_counter()
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
ROOT = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
ROOT.mkdir(parents=True, exist_ok=True)
WORK=ROOT/'cabin'
WORK.mkdir(exist_ok=True)
ARGS=sys.argv[sys.argv.index('--')+2:] if '--' in sys.argv else []
def info(*args):
    print(f'{time.perf_counter()-T0:6.2f}s  ',*args,flush=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=bpy.context.scene
scene.name='1051   •   Market & Wharves'
scene.unit_settings.system='METRIC'
scene.unit_settings.scale_length=1
scene.unit_settings.length_unit='METERS'
scene.render.engine='CYCLES'
scene.cycles.device='GPU'
prefs=bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type='OPTIX'
prefs.refresh_devices()
for dev in prefs.devices:
    dev.use=dev.type=='OPTIX'
    if dev.use: info('OptiX',dev.name)
scene.cycles.samples=96
scene.cycles.preview_samples=24
scene.cycles.use_denoising=True
scene.cycles.denoiser='OPTIX'
scene.cycles.max_bounces=12
scene.cycles.transparent_max_bounces=18
scene.cycles.transmission_bounces=8
scene.cycles.diffuse_bounces=4
scene.cycles.glossy_bounces=5
scene.cycles.sample_clamp_indirect=12
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.render.resolution_x=2560
scene.render.resolution_y=1440
scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG'
scene.render.image_settings.color_mode='RGBA'
scene.world=bpy.data.worlds.new('Ambient daylight')
scene.world.use_nodes=True
scene.world.node_tree.nodes['Background'].inputs[0].default_value=(.645,.653,.685,1)
saloon=bpy.data.collections.new('Interior')
scene.collection.children.link(saloon)
bpy.context.preferences.filepaths.save_version=0
X=V((1,0,0)); Y=V((0,1,0)); Z=V((0,0,1))
TAU=pi*2
def clamp(a,lo=0.,hi=1.): return min(max(a,lo),hi)
def smooth(a):
    a=clamp(a)
    return a*a*(3-2*a)
def mix(a,b,t): return a+(b-a)*t
def seq(a,b,n): return [mix(a,b,i/n) for i in range(n+1)]
def spaced(a,b,pitch): return seq(a,b,max(1,round(abs(a-b)/pitch)))
def ring(n): return [i*TAU/n for i in range(n)]
def sgn(x): return 1 if x>=0 else -1
def bern(a,b,c,d,t):
    u=1-t
    return a*(u*u*u)+b*(3*u*u*t)+c*(3*u*t*t)+d*(t*t*t)
def curve(points,n):
    return [bern(*map(V,points),t) for t in seq(0,1,n)]
def hermite(z,tab):
    if z<=tab[0][0]: return tab[0][1]
    for i in range(1,len(tab)):
        b,y1,m1=tab[i]
        if z<=b:
            a,y0,m0=tab[i-1]; h=b-a; t=(z-a)/h
            return bern(y0,y0+m0*h/3,y1-m1*h/3,y1,t)
    return tab[-1][1]
def rgb(h):
    if not isinstance(h,str):return tuple(h)
    return tuple((x/12.92 if x<.04045 else ((x+.055)/1.055)**2.4) for x in [int(h[i:i+2],16)/255 for i in [0,2,4]])
def paint(label,color,rough=.35,metal=0,coat=0,em=None,power=0,alpha=1.,texture=None):
    m=bpy.data.materials.new(label)
    m.use_nodes=True
    m.diffuse_color=(*rgb(color),alpha)
    m.metallic=metal; m.roughness=rough
    nt=m.node_tree
    bs=nt.nodes.get('Principled BSDF')
    bs.location=(10,350)
    nt.nodes.get('Material Output').location=(350,330)
    def setinput(k,v): bs.inputs[k].default_value=v
    setinput('Base Color',(*rgb(color),1))
    setinput('Roughness',rough);setinput('Metallic',metal)
    setinput('Coat Weight',coat);setinput('Coat Roughness',rough*.66)
    setinput('IOR',1.48)
    if em:
        setinput('Emission Color',(*rgb(em),1));setinput('Emission Strength',power)
    if alpha<1:
        setinput('Alpha',alpha)
        m.surface_render_method='BLENDED'
        m.use_transparency_overlap=True
    if texture is not None:
        def node(tp,x,y):
            q=nt.nodes.new(tp);q.location=x,y;return q
        coords=node('ShaderNodeTexCoord',-1120,140)
        noise=node('ShaderNodeTexNoise',-649,120)
        link=nt.links.new
        if texture=='grain':
            scale=node('ShaderNodeVectorMath',-875,138)
            scale.operation='MULTIPLY'
            scale.inputs[1].default_value=(24.,24.,2450.)
            link(coords.outputs['Object'],scale.inputs[0])
            link(scale.outputs[0],noise.inputs['Vector'])
            noise.inputs['Scale'].default_value=1
            strength,distance=.19,.000083
        else:
            link(coords.outputs['Object'],noise.inputs['Vector'])
            noise.inputs['Scale'].default_value=340 if texture=='enamel' else 790
            strength,distance=(.078,.000082) if texture=='enamel' else (.35,.00031)
        noise.inputs['Detail'].default_value=2.4
        noise.inputs['Roughness'].default_value=.55
        bump=node('ShaderNodeBump',-274,68)
        bump.inputs['Strength'].default_value=strength
        bump.inputs['Distance'].default_value=distance
        link(noise.outputs['Fac'],bump.inputs['Height']);link(bump.outputs[0],bs.inputs['Normal'])
    return m
# Mesh accumulation keeps the Outliner in assemblies. Winding follows the
# surface coordinates or the positive axis of a turned part.
class Part:
    def __init__(self,name):
        self.name=name;self.v=[];self.f=[];self.mat=[];self.slots=[];self.smooth=[];self.n={};self.uv={}
    def vtx(self,p,n=None):
        i=len(self.v);self.v.append(tuple(p))
        if n is not None:self.n[i]=tuple(n)
        return i
    def face(self,indices,m,rev=False,sm=True):
        if m not in self.slots: self.slots.append(m)
        self.f.append(tuple(reversed(indices)) if rev else tuple(indices))
        self.mat.append(self.slots.index(m));self.smooth.append(sm)
    def strip(self,a,b,m,rev=False,loop=False,sm=True):
        for i in range(0 if loop else 1,len(a)):
            p,q,r,s=a[i-1],a[i],b[i],b[i-1]
            if p==q and r==s: continue
            if p==q:self.face((q,r,s),m,rev,sm)
            elif r==s:self.face((p,q,r),m,rev,sm)
            elif p==s:self.face((p,q,r),m,rev,sm)
            elif q==r:self.face((p,q,s),m,rev,sm)
            else:self.face((p,q,r,s),m,rev,sm)
    def grid(self,rows,m,rev=False,loop=False,sm=True,norm=None):
        last=None
        for j,row in enumerate(rows):
            a=[self.vtx(p,norm(i,j) if norm else None) for i,p in enumerate(row)]
            if last is not None:self.strip(last,a,m if not isinstance(m,list) else m[j-1],rev,loop,sm)
            last=a
    def finish(self):
        if not self.f:return
        me=bpy.data.meshes.new(self.name)
        me.from_pydata(self.v,[],self.f)
        for m in self.slots: me.materials.append(m)
        me.polygons.foreach_set('material_index',self.mat)
        me.polygons.foreach_set('use_smooth',self.smooth)
        texcoords(self,me)
        if self.n:
            nn=[(0,0,0)]*len(self.v)
            for i,n in self.n.items():nn[i]=n
            me.normals_split_custom_set_from_vertices(nn)
        me.update()
        ob=bpy.data.objects.new(self.name,me);saloon.objects.link(ob)
        return ob
def axes(n):
    n=V(n).normalized()
    a=(Z if abs(n.z)<.85 else X).cross(n).normalized()
    return a,n.cross(a),n
def turned(P,origin,normal,prof,m,count=32,closed=False,cap=True,flat=False):
    """Lathe profile of (radius, axial station), from inboard to outboard."""
    a,b,n=axes(normal);o=V(origin)
    directions=[cos(q)*a+sin(q)*b for q in ring(count)]
    c=[]
    for r,h in prof:
        ctr=o+h*n
        if r<1e-7:c.append([P.vtx(ctr)]*count)
        else:c.append([P.vtx(ctr+r*p) for p in directions])
    for i in range(0 if closed else 1,len(c)):
        mat=m if not isinstance(m,list) else m[i-1]
        P.strip(c[i-1],c[i],mat,loop=True,sm=not flat)
    if cap and not closed:
        for idx in (0,-1):
            if prof[idx][0]>1e-7:
                P.face(c[idx],m if not isinstance(m,list) else m[idx],idx==0,False)
def rod(P,p,q,r,m,count=16,roll=0.,flat=False):
    p,q=V(p),V(q)
    h=(q-p).length
    e=min(r*.75,h*.45,roll)
    prof=[(r-e,0),(r-e*.29,.29*e),(r,e),(r,h-e),(r-e*.29,h-e*.29),(r-e,h)] if e else [(r,0),(r,h)]
    turned(P,p,q-p,prof,m,count,flat=flat)
def pip(P,o,n,r,m,h=None,N=10):
    if h is None:h=r*.53
    turned(P,o,n,[(r*.87,-r*.19),(r,0),(r*.93,h*.51),(r*.62,h*.87),(0,h)],m,N,cap=False)
def bolt(P,o,n,r):
    hexmat,washer=nickel,steel
    n=V(n).normalized()
    if washer is not None:turned(P,o,n,[(r*1.23,-.0008),(r*1.24,r*.185),(r*1.16,r*.26)],washer,16)
    turned(P,o,n,[(r,r*.2),(r,r*.78),(r*.84,r*.94)],hexmat,6,flat=True)
def tube(P,pts,r,m,N=10,loop=False,cap=True):
    pts=[V(p) for p in pts];k=len(pts)
    rings=[];b=None
    for i,p in enumerate(pts):
        t=(pts[(i+1)%k] if i<k-1 or loop else p)-(pts[i-1] if i or loop else p)
        t.normalize()
        if b is None:a,b,t=axes(t)
        else:
            a=b.cross(t).normalized(); b=t.cross(a)
        rings.append([P.vtx(p+(a*cos(v)+b*sin(v))*(r if isinstance(r,(float,int)) else r[i])) for v in ring(N)])
    for i in range(0 if loop else 1,k):P.strip(rings[i-1],rings[i],m,loop=True)
    if not loop and cap:
        P.face(rings[0],m,True,False);P.face(rings[-1],m,False,False)
def rr(xl,xr,bot,top,r,n=6,nx=1,nz=1,square=False):
    """Counterclockwise developed fillet. Corner order SW SE NE NW."""
    radii=[r]*4 if isinstance(r,(float,int)) else r
    out=[]
    for j,(sx,sy) in enumerate([(-1,-1),(1,-1),(1,1),(-1,1)]):
        a=radii[j];xx=(xl if sx<0 else xr)-sx*a;yy=(bot if sy<0 else top)-sy*a
        for i in range(n+1):
            t=pi+pi*.5*(j+i/n)
            u,v=cos(t),sin(t)
            f=a/max(abs(u),abs(v)) if square else a
            out.append((xx+f*u,yy+f*v))
        x0,y0=out[-1]
        if j%2==0:
            x1=(xr-radii[1]) if j==0 else (xl+radii[3])
            out.extend((x,y0) for x in seq(x0,x1,nx)[1:-1])
        else:
            y1=(top-radii[2]) if j==1 else (bot+radii[0])
            out.extend((x0,y) for y in seq(y0,y1,nz)[1:-1])
    return out
def local(o,a,b,n):
    o,a,b,n=map(V,(o,a,b,n))
    return lambda x,z,d=0:o+x*a+z*b+d*n
def inset(rect,q):
    l,r,b,t=rect
    return (l+q,r-q,b+q,t-q)
def expand(r,q):
    if isinstance(r,(tuple,list)):return [max(.0001,v+q) for v in r]
    return max(.0001,r+q)
def plaque(P,M,rect,r,d0,d1,m,bevel=.0015,rev=False,n=5,segments=(1,1),caps=True):
    e=min(bevel,(d1-d0)*.48,r*.72,(rect[1]-rect[0])*.22,(rect[3]-rect[2])*.22)
    prof=[(e,d0),(.293*e,d0+.293*e),(0,d0+e),(0,d1-e),(.293*e,d1-.293*e),(e,d1)] if e>0 else [(0,d0),(0,d1)]
    rings=[]
    for off,d in prof:
        rings.append([P.vtx(M(x,z,d)) for x,z in rr(*inset(rect,off),r-off,n,*segments)])
    for i in range(1,len(rings)):P.strip(rings[i-1],rings[i],m,rev,True)
    if caps:
        P.face(rings[0],m,not rev,False);P.face(rings[-1],m,rev,False)
def block(P,o,a,b,n,L,H,D,r,m,e=.0014):
    plaque(P,local(o,a,b,n),(-L*.5,L*.5,-H*.5,H*.5),r,-D*.5,D*.5,m,e)
def path_rr(P,M,rect,r,d,width,m,N=8,nx=1,nz=1):
    tube(P,[M(u,v,d) for u,v in rr(*rect,r,8,nx,nz)],width,m,N,True)

# Loft coordinates in developed length, using constant arc spacing around the
# corners. Both ends share the belt section but have different rake and crown.
HALF=1.223; NOSE=6.9695; TAIL=6.9735
JCT={1:5.92,-1:5.63}
TIP={1:NOSE,-1:TAIL}
SILL=1.743;BELT=1.596; LINTEL=2.442; CLBASE=2.529
REVEAL=2.811; COVE=2.953; PEAK=3.353
SCHED={}; STOP={}
for end in (-1,1):
    L=TIP[end]-JCT[end]
    s0=JCT[end]
    data=[(s0,0.,1.)]
    for i in range(1,4097):
        a=pi*.5*i/4096
        x,y=sin(a)**(2/3.08),max(0,cos(a))**(2/3.08)
        s,px,py=data[-1]
        data.append((s+hypot((x-px)*L,(y-py)*HALF),x,y))
    STOP[end]=data[-1][0]
    SCHED[end]=data,[p[0] for p in data]
F=STOP[1]; R=STOP[-1]
FQ=1.148; RQ=1.173
FA=F-FQ; RA=-R+RQ
WINREAR=-5.888;LEFTF=5.405;PILOT=6.022
DOORS=[(-1.362,-.192),(5.073,6.397)]
LOWERS={-1:[(-R,DOORS[0][0]),(DOORS[0][1],DOORS[1][0]),(DOORS[1][1],F)],1:[(-R,F)]}
BAYS={-1:[(WINREAR,DOORS[0][0],6),(DOORS[0][1],DOORS[1][0],6)],1:[(WINREAR,LEFTF,13)]}
TRUCKS=(-3.467,3.467)
@lru_cache(maxsize=60000)
def polar(s):
    k=sgn(s)
    x=abs(s)
    if x<=JCT[k]:return (0,0.,1.)
    data,arc=SCHED[k]
    i=min(len(arc)-1,bisect.bisect_left(arc,x))
    s0,a,b=data[i-1];s1,c,d=data[i]
    t=clamp((x-s0)/(s1-s0))
    return k,mix(a,c,t),mix(b,d,t)
@lru_cache(maxsize=40000)
def dimensions(z):
    if z>COVE:
        a,b=0.,1.
        for _ in range(27):
            t=(a+b)*.5
            if crownZ(t)>z:b=t
            else:a=t
        return crownDims((a+b)*.5)
    w=hermite(z,[(.203,1.176,.187),(.43,1.210,.097),(.655,HALF,0),(1.495,HALF,0),(1.743,1.216,-.042),(2.442,1.184,-.053),(2.745,1.154,-.185),(COVE,1.094,-.464)])
    f=hermite(z,[(.203,NOSE-.033,.17),(.472,NOSE,0),(1.64,NOSE,0),(1.817,NOSE-.018,-.179),(2.394,NOSE-.135,-.208),(2.647,NOSE-.162,.035),(2.759,NOSE-.146,.127),(COVE,NOSE-.143,-.219)])
    r=hermite(z,[(.204,TAIL-.14,.60),(.539,TAIL-.027,.24),(.794,TAIL,0),(1.635,TAIL,0),(1.829,TAIL-.013,-.141),(2.411,TAIL-.134,-.257),(2.741,TAIL-.249,-.484),(COVE,TAIL-.397,-.951)])
    return w,f,r
def crownZ(t):return bern(COVE,3.210,PEAK,PEAK,t)
def crownDims(t):
    return (bern(1.094,.974752,.721,0,t),bern(NOSE-.143,NOSE-.199283,6.569,JCT[1],t),bern(TAIL-.397,TAIL-.641407,6.194,JCT[-1],t))
def base(s,k,dims,d=0):
    w,hf,hr=dims
    e,x,y=polar(s)
    if e:
        a=(hf if e>0 else hr)-JCT[e]
        px,py=e*(JCT[e]+x*a),k*w*y
        if d:
            nx=e*x**2.08/max(a,.0001);ny=k*y**2.08/max(w,.0001)
            scale=d/max(1e-7,hypot(nx,ny))
            px+=nx*scale;py+=ny*scale
        return px,py
    return s,k*(w+d)
def S(k,s,z,d=0.):
    return V((*base(s,k,dimensions(z),d),z))
def side(k):return lambda s,z,d=0.:S(k,s,z,d)
def endface(e):
    return lambda u,z,d=0.:S(e*sgn(u),e*(STOP[e]-abs(u)),z,d)
def normal(M,u,z,rev=False):
    n=(M(u+.001,z,0)-M(u-.001,z,0)).cross(M(u,z+.001,0)-M(u,z-.001,0)).normalized()
    return -n if rev else n
def stations(a,b,coarse=.126,detail=.016):
    x=[a]
    for u in (-JCT[-1],JCT[1],b):
        if u<=x[-1] or u>b: continue
        pitch=coarse if -JCT[-1]<=(x[-1]+u)/2<=JCT[1] else detail
        x.extend(seq(x[-1],u,ceil((u-x[-1])/pitch))[1:])
    return x
import numpy as np
def finish(name,*xs,**kw):return paint('Saloon  |  '+name,*xs,**kw)
ivory=finish('Buttermilk lacquer','F3D6AD',.25,.065,.37,texture='enamel')
pale=finish('Old ivory','E1BB90',.32,.08,.27)
ceiling=finish('Linen white','F2DAB7',.275,.06,.3,texture='enamel')
sill=finish('Honey maple','B7793B',.23,.04,.36)
sage=finish('Laurel enamel','68765A',.245,.19,.48,texture='enamel')
edge=finish('Olive welting','37402F',.32,.17,.25)
kelly=finish('Green sun glass','007748',.26,.09,.27)
chrome=finish('Polished chrome','E9E7E4',.15,.963,.25)
nickel=finish('Satin nickel','C6C1B8',.26,.863,.23)
steel=finish('Pewter','817972',.32,.82,.17)
brass=finish('Polished brass','FFBB58',.21,.88,.21)
bronze=finish('Oxidised brass','AD722D',.29,.76,.27)
rubber=finish('Bellows','171619',.43,.045)
coal=finish('Stove black','29262A',.29,.44,.21)
bak=finish('Bakelite','140F11',.215,.14,.48)
floor=finish('Charcoal rubber','3A3636',.456,.06,.12,texture='cast')
flute=finish('Tread ridges','514D4B',.398,.06,.09,texture='cast')
stripe=finish('Rubber edging','252329',.405,.12,.1)
leather=finish('Oxblood strap','6B3824',.36,.07,.15,texture='cast')
flax=finish('Linen stitch','EAC797',.66)
vinyl=finish('Bottle green embossed vinyl','224930',.34,.04,.135)
welt=finish('Bound edges','102A1A',.275,.07,.29)
willow=finish('Jade edge yarn','426449',.49,.03,.17)
oak=finish('Clear-varnished quarter sawn oak','924722',.245,.02,.5)
copper=finish('Seat beading','B5682E',.261,.57,.22)
milk=finish('Opal bowl','FFF2D0',.24,.04,.31,'FFD291',8.4)
white=finish('Frosted centre','FFF6CF',.24,.05,.35,'FFE1AA',11)
glow=finish('Warm step light','FFE9BA',.31,.06,.33,'FFCA81',3.4)
ruby=finish('Stop button','9C291C',.227,.18,.4)
amber=finish('Amber jewel','FF851F',.169,.2,.41,'FF892B',.47)
dialglass=finish('Optical glass','8EAAA0',.094,.42,.16,alpha=.079)
def maptex(m,key,normalmap=False):
    nt=m.node_tree
    n=nt.nodes.new('ShaderNodeTexImage');n.location=(-705,368)
    n.image=bpy.data.images.load(str(WORK/(key+'.png')),check_existing=True)
    n.image.name='1051 · '+key
    bs=nt.nodes.get('Principled BSDF')
    if normalmap:
        n.image.colorspace_settings.name='Non-Color'
        bump=nt.nodes.new('ShaderNodeNormalMap');bump.location=(-262,340)
        bump.inputs['Strength'].default_value=1.2
        nt.links.new(n.outputs[0],bump.inputs[1]);nt.links.new(bump.outputs[0],bs.inputs['Normal'])
    else:nt.links.new(n.outputs[0],bs.inputs['Base Color'])
    return m
maptex(vinyl,'grain',True);maptex(oak,'oak')
@lru_cache(None)
def printmat(key):return maptex(finish('Lithograph • '+key,'F5D6A0',.405,.025,.08),key)
def texcoords(P,me):
    if not P.uv and oak not in P.slots and vinyl not in P.slots:return
    uv=me.uv_layers.new(name='Print')
    v=np.array(P.v,np.float32)
    if vinyl in P.slots:uvs=np.stack([(v[:,1]+v[:,0]*.72)*2.15,(v[:,2]+v[:,0]*.53-v[:,1]*.22)*2.15],1)
    else:uvs=np.zeros((len(v),2),np.float32)
    for i,pt in P.uv.items():uvs[i]=pt
    if oak in P.slots:
        for f,idx in zip(P.f,P.mat):
            if P.slots[idx]==oak:
                for i in f:
                    x,y,z=P.v[i];uvs[i]=((y+x*.78)*1.04,(z+x*.08-y*.016)*1.7)
    vi=np.empty(len(me.loops),np.int32);me.loops.foreach_get('vertex_index',vi)
    uv.data.foreach_set('uv',np.ascontiguousarray(uvs[vi],dtype=np.float32).ravel())
def printface(P,M,key,w,h,cols=1,rows=1):
    loops=[]
    for j in range(rows+1):
        line=[]
        for i in range(cols+1):
            u,v=i/cols,j/rows
            a=P.vtx(M((u-.5)*w,(v-.5)*h))
            P.uv[a]=u,v;line.append(a)
        if loops:P.strip(loops[-1],line,printmat(key))
        loops.append(line)
def discprint(P,M,key,r):
    ids=[]
    for t in ring(80):
        a=P.vtx(M(r*cos(t),r*sin(t)));P.uv[a]=.5+.5*cos(t),.5+.5*sin(t);ids.append(a)
    P.face(ids,printmat(key),sm=False)
def badge(P,o,a,b,key,w,h,metal=nickel):
    n=a.cross(b);o=V(o)
    block(P,o,a,b,n,w+.008,h+.008,.004,.004,metal,.001)
    printface(P,local(o+.0022*n,a,b,n),key,w,h)
    for j in (-1,1):pip(P,o+.0023*n+j*(w*.5-.004)*a,n,.0021,metal)
def box(P,o,w,h,d,r,m,e=.0015):block(P,o,X,Y,Z,w,h,d,r,m,e)
def circ(P,o,n,r,w,m,N=32):
    a,b,n=axes(n)
    tube(P,[V(o)+r*(a*cos(t)+b*sin(t)) for t in ring(N)],w,m,8,True)
def fast(P,o,n,r=.004,m=nickel):
    a,b,n=axes(n);u=V(o)
    turned(P,o,n,[(r,-r*.21),(r,0),(r*.9,r*.29),(r*.65,r*.45),(0,r*.51)],m,12,cap=False)
    q=u+n*(r*.462);v=(a*.57+b*.24)*r
    rod(P,q-v,q+v,r*.082,coal,6)
def ball(P,o,r,m,S=18,T=12):
    turned(P,o,Z,[(r*cos(t),r*sin(t)) for t in seq(-pi/2,pi/2,T)],m,S)
def copy(base,name,shift):
    o=base.copy();o.name=name;o.location+=V(shift);saloon.objects.link(o);return o
def sole(P,o,r=.016):
    turned(P,o,Z,[(r*2.25,0),(r*2.22,.003),(r*1.92,.005),(r*1.68,.006),(r*1.32,.009),(r*1.09,.019),(r*1.17,.024),(r*1.12,.028),(r,.029)],chrome,26)
    for t in ring(3):pip(P,V(o)+V((r*1.76*cos(t),r*1.76*sin(t),.005)),Z,.0034,nickel)
def ferrule(P,o,n,r=.016,long=.03,m=chrome):
    a,b,n=axes(n);o=V(o)
    turned(P,o-n*(long*.5),n,[(r*.99,0),(r*1.19,.001),(r*1.28,.003),(r*1.23,.005),(r*1.23,long-.005),(r*1.28,long-.003),(r*1.19,long-.001),(r*.99,long)],m,24)
    fast(P,o+a*(1.23*r),a,r*.25)
def strip(P,M,xs,prof,m,rev=False):
    P.grid([[M(x,z,d) for x in xs] for z,d in prof],m,rev)
def bead(P,M,xs,z,d,w,m,n=10):
    tube(P,[M(x,z,d) for x in xs],w,m,n)
def onwall(P,M,x,z,d,k,r=.0048,m=ivory):
    pip(P,M(x,z,d),normal(M,x,z,k<0),r,m)
def plinth(P,x,y,z,w,h,d,r,m):box(P,(x,y,z),w,h,d,r,m,min(.004,d*.23))
FL=.909
def deck():
    P=Part('Deck  |  Asphalt composition and ribbed India rubber')
    # Floor follows both end radii and stops at the innermost riser.
    xs=sorted(set(stations(-R+.0002,F-.0002,.26,.021)+[i for a,b in DOORS for i in (a-.01,b+.01)]))
    for a,b in zip(xs,xs[1:]):
        entry=any(l-.01<(a+b)/2<h+.01 for l,h in DOORS)
        row=[]
        for k,s in ((-1,a),(-1,b),(1,b),(1,a)):
            p=S(k,s,.909,-.061)
            if k<0 and entry:p.y=-.897
            row.append(p)
        A=[P.vtx(p) for p in row];B=[P.vtx(p-Z*.073) for p in row]
        P.face(A,floor,sm=False);P.face(B,stripe,True,False)
        for i in (1,3):P.face([B[i-1],B[i],A[i],A[i-1]],stripe,sm=False)
    for y in seq(-1.12,1.12,224):
        xmn=-5.63-(6.889-5.63)*(1-(abs(y)/1.137)**3.08)**(1/3.08)
        xmx=5.92+(6.885-5.92)*(1-(abs(y)/1.137)**3.08)**(1/3.08)
        for l,h in ([(xmn,-1.38),(-.173,5.056)] if y<-.889 else [(xmn,xmx)]):
            rows=[[(x,y+dy,FL+z) for x in [l,h]] for dy,z in [(-.0036,-.0003),(-.00335,.0014),(-.00235,.002),(.00235,.002),(.00335,.0014),(.0036,-.0003)]]
            P.grid(rows,flute)
    for y in (-.813,-.416,.416,.813):
        box(P,(0,y,FL+.001),12.87,.011,.004,.004,stripe,.001)
        for x in spaced(-6.31,6.31,.31):pip(P,(x,y,FL+.0028),Z,.0026,steel)
    for x in (-5.86,-1.424,4.985):
        box(P,(x,0,FL+.002),.02,2.243,.004,.005,steel,.0009)
        for y in spaced(-1.06,1.06,.14):pip(P,(x,y,FL+.004),Z,.003,nickel)
    P.finish()
    for k in (1,-1):
        M=side(k)
        P=Part(('Left' if k==1 else 'Right')+'  |  Kick panels, heaters and sill caps')
        for l,h in LOWERS[k]:
            def M(x,z,d=0):
                jamb=k<0 and any(abs(x-u)<.09 for a,b in DOORS for u in (a,b))
                return S(k,x,z,min(d,-.095) if jamb else d)
            l+=.007 if l>-R else 0; h-=.007 if h<F else 0
            xs=stations(l,h)
            strip(P,M,xs,[(.849,-.070),(.944,-.070),(1.014,-.070),(1.558,-.070),(1.695,-.070),(1.733,-.070)],sage,k<0)
            strip(P,M,xs,[(.898,-.087),(.918,-.087),(.932,-.078),(.937,-.077),(.98,-.077),(.991,-.076),(.992,-.068)],steel,k<0)
            strip(P,M,xs,[(1.633,-.066),(1.649,-.091),(1.662,-.096),(1.712,-.096),(1.734,-.085),(1.739,-.062)],oak,k<0)
            bead(P,M,xs,1.722,-.093,.006,sill)
            bead(P,M,xs,1.652,-.092,.004,brass)
            for x in spaced(l+.025,h-.025,.731):
                tube(P,[M(x,z,-.071) for z in seq(.99,1.653,6)],.003,edge)
                for z in [1.042,1.35,1.605,1.688]:onwall(P,M,x,z,-.096 if z>1.64 else -.072,k,.0047,nickel)
            if h-l<1:continue
            for x in spaced(max(l,-7.2)+.435,min(h,5.3)-.436,.872):
                if abs(x)>5.57 or (k<0 and any(a-.34<x<b+.34 for a,b in DOORS)):continue
                block(P,(x,k*1.132,1.081),X,Z,-Y,.646,.176,.047,.018,edge,.006)
                for dz in range(6):
                    block(P,(x,k*1.1065,1.031+dz*.019),X,Z,-Y,.59,.009,.005,.004,rubber,.001)
                    rod(P,(x-.294,k*1.103,1.036+dz*.019),(x+.294,k*1.103,1.036+dz*.019),.0021,sage,8)
        P.finish()
deck()
info('Ribbed deck and heater runs')
def frames():
    for k in (1,-1):
        def M(x,z,d=0):
            jamb=k<0 and any(abs(x-u)<.089 for a,b in DOORS for u in (a,b))
            return S(k,x,z,d-.016-(.037 if jamb else 0))
        desc='Left' if k>0 else 'Right'
        P=Part(desc+'  |  Sash liners and ventilator catches')
        D=Part(desc+'  |  Stiles, cornices and head linings')
        def beadframe(bounds,r,w,d,m,steps=12):
            path_rr(P,M,bounds,r,d,w,m,9,steps,12)
        def stile(l,w=.037):
            strip(D,M,seq(l-w,l+w,4),[(z,-.057) for z in seq(1.723,2.462,15)],ivory,k<0)
            for j in (-1,1):
                tube(D,[M(l+j*w,z,-.054) for z in seq(1.729,2.455,13)],.005,ivory,10)
            for z in (1.788,1.924,2.152,2.383):onwall(D,M,l+.012,z,-.057,k)
        for l,h,num in BAYS[k]:
            xs=stations(l,h,.087)
            strip(D,M,xs,[(1.718,-.078),(1.735,-.081),(1.749,-.075),(1.760,-.056),(1.764,-.052)],ivory,k<0)
            strip(D,M,xs,[(2.418,-.053),(2.431,-.063),(2.445,-.064),(2.456,-.056),(2.501,-.056),(2.529,-.049),(2.55,-.047)],ivory,k<0)
            for z,d,r,m in [(2.445,-.063,.005,pale),(2.509,-.054,.007,ivory),(1.739,-.079,.0055,nickel)]:
                bead(D,M,xs,z,d,r,m)
            for i in range(num):
                a=mix(l,h,i/num);b=mix(l,h,(i+1)/num);x=(a+b)/2
                stile(a,.031 if i==0 else .039)
                rect=(a+.047,b-.047,1.762,2.422)
                beadframe(rect,.023,.0049,-.052,ivory)
                beadframe(inset(rect,.009),.014,.0041,-.046,coal)
                beadframe(inset(rect,.015),.008,.0034,-.038,nickel)
                stand=(a+.087,b-.087,2.547,2.784)
                beadframe(stand,.106,.0042,-.043,ivory)
                beadframe(inset(stand,.009),.097,.0031,-.034,rubber)
                beadframe(inset(stand,.013),.093,.0022,-.028,chrome)
                xx=seq(a+.061,b-.061,14)
                strip(P,M,xx,[(1.970,-.025),(1.972,-.034),(1.976,-.036),(1.99,-.036),(1.994,-.029),(1.994,-.022)],nickel,k<0)
                bead(P,M,xx,1.991,-.035,.0022,chrome)
                strip(P,M,xx,[(2.378,-.023),(2.380,-.032),(2.399,-.032),(2.401,-.027)],nickel,k<0)
                for u in (a+.093,b-.093,x):
                    for z in (1.981,2.391):onwall(P,M,u,z,-.036 if z<2 else -.033,k,.0038,chrome)
                for u in (a+.076,x,b-.076):
                    tube(P,[M(u,z,-.025) for z in seq(1.787,2.398,14)],.007,steel,12)
                    tube(P,[M(u-.003,z,-.031) for z in seq(1.787,2.398,14)],.002,chrome,8)
                for z,d in ((1.994,-.044),(2.552,-.044)):
                    o=M(x,z,d);n=normal(M,x,z,k<0);a0=Z.cross(n).normalized();b0=n.cross(a0)
                    block(P,o,a0,b0,n,.066,.018,.019,.005,nickel,.002)
                    rod(P,o+.003*b0,o+.039*n+.014*b0,.006,chrome,12,.002)
                    rod(P,o-.019*a0+.038*n+.014*b0,o+.019*a0+.038*n+.014*b0,.008,chrome,14,.003)
                    for j in (-1,1):fast(P,o+.025*j*a0+.01*n,n,.0033)
                for z in (2.465,2.527,2.672,2.783):onwall(D,M,a+.012,z,-.047,k)
            stile(h,.03)
        if k==1:
            stile(PILOT)
            beadframe((LEFTF+.043,PILOT-.038,1.761,2.422),.029,.0048,-.054,ivory)
            beadframe((PILOT+.041,FA-.053,1.761,2.421),(.073,.082,.183,.051),.005,-.054,ivory,28)
        beadframe((RA+.065,WINREAR-.068,1.763,2.421),(.079,.065,.071,.298),.005,-.054,ivory,30)
        for a,b in [(RA,WINREAR),(LEFTF if k==1 else 5.073,FA)]+([DOORS[0]] if k<0 else []):
            strip(D,M,stations(a,b,.041),[(z,-.063) for z in seq(2.423,2.817,18)],ivory,k<0)
            bead(D,M,stations(a,b),2.45,-.078,.007,pale)
        if k<0:strip(D,M,stations(6.397,FA),[(z,-.068) for z in seq(1.717,2.449,15)],ivory,True)
        for q in [WINREAR]+([LEFTF] if k>0 else [x for a,b in DOORS for x in (a,b)]):
            strip(D,M,seq(q-.037,q+.037,6),[(z,-.078) for z in seq(2.427,2.82,13)],ivory,k<0)
            for z in (2.5,2.757):onwall(D,M,q,z,-.08,k)
            for j in (-1,1):
                x=q+.036*j
                D.grid([[S(k,x,z,d) for d in (-.045,-.067,-.098,-.135 if k<0 else -.0985)] for z in seq(2.462,2.816,16)],ivory,k*j<0)
                tube(D,[M(x,z,-.077) for z in seq(2.458,2.818,16)],.0049,ivory,12)
        for l,h,num in BAYS[k]:
            for x in seq(l,h,num):
                xx=x+.01 if x<h else x-.01
                strip(D,M,seq(xx-.012,xx+.012,3),[(z,-.039) for z in seq(2.515,2.812,14)],ivory,k<0)
                for z in (2.523,2.672,2.783):onwall(D,M,xx,z,-.039,k,.0042)
            xr=stations(l,h,.081)
            strip(D,M,xr,[(2.773,-.036),(2.786,-.044),(2.802,-.048),(2.818,-.046),(2.829,-.040)],ivory,k<0)
            bead(D,M,xr,2.799,-.05,.005,ivory)
        for x in (FA,RA):
            strip(D,M,seq(x-.033,x+.033,6),[(z,-.079) for z in seq(1.717,2.816,23)],ivory,k<0)
            for z in spaced(1.793,2.763,.142):onwall(D,M,x,z,-.08,k)
        P.finish();D.finish()
    for e,lim,top in ((1,FQ,2.694),(-1,RQ,2.842)):
        M=lambda u,z,d=0:endface(e)(u,z,d-.021)
        P=Part(('Cab' if e==1 else 'Observation end')+'  |  Window garnish')
        for j in (-1,1):
            rect=(.020,lim-.06,1.775,top-.070) if j>0 else (-lim+.06,-.020,1.775,top-.070)
            rad=(.102,.160,.199,.101) if e>0 else (.078,.169,.442,.085)
            if j<0:rad=rad[1],rad[0],rad[3],rad[2]
            path_rr(P,M,rect,rad,-.076,.0065,ivory,10,48,22)
            path_rr(P,M,inset(rect,.015),expand(rad,-.015),-.062,.0042,rubber,9,48,22)
        xs=seq(-lim,lim,114)
        strip(P,M,xs,[(1.704,-.095),(1.749,-.095),(1.765,-.086),(1.773,-.082)],ivory,True)
        strip(P,M,xs,[(top-.054,-.079),(top-.03,-.095),(top-.015,-.094),(top,-.076),(max(top,2.817)+.001,-.071)],ivory,True)
        bead(P,M,xs,top-.031,-.096,.006,ivory)
        tube(P,[M(0,z,-.079) for z in seq(1.746,top-.015,23)],.0115,ivory,14)
        for z in spaced(1.827,top-.11,.161):onwall(P,M,0,z,-.091,-1,.0044)
        if e<0:
            badge(P,M(0,2.797,-.128),Y,Z,'support',.242,.047,brass)
        P.finish()
frames()
def entrances():
    M=lambda x,z,d=0:S(-1,x,z,d-.019)
    for no,(l,h) in enumerate(DOORS):
        P=Part(('Front' if no else 'Centre')+'  |  Fold gear, entry steps and threshold')
        # Formed steps occupy the recess behind the lower leaf glazing.
        for z,y,depth in ((.421,-1.013,.167),(.654,-.972,.103),(.896,-.963,.135)):
            w=h-l-.106
            box(P,((l+h)/2,y,z),w,depth,.028,.009,stripe,.003)
            box(P,((l+h)/2,y-depth*.5+.009,z+.01),w,.026,.018,.007,nickel,.003)
            for u in seq(y-depth*.5+.03,y+depth*.5-.008,8):
                rod(P,(l+.058,u,z+.014),(h-.058,u,z+.014),.0029,steel,9)
            if z<.8:
                box(P,((l+h)/2,y+.5*depth-.01,z+(.074 if z>.6 else .108)),w,.019,.144 if z>.6 else .211,.004,sage,.002)
        box(P,((l+h)/2,-.901,.899),h-l-.03,.093,.033,.008,nickel,.003)
        for u in seq(-.923,-.873,5):rod(P,(l+.034,u,.915),(h-.034,u,.915),.0019,steel,8)
        for x in spaced(l+.022,h-.022,.12):pip(P,(x,-.938,.914),Z,.004,chrome)
        for x in (l-.012,h+.012):
            strip(P,M,seq(x-.026,x+.026,6),[(z,-.115) for z in seq(.862,2.437,22)],ivory,True)
            for a in (x-.024,x+.024):
                tube(P,[M(a,z,-.111) for z in seq(.861,2.453,21)],.0075,pale,9)
            for z in spaced(.984,2.332,.216):onwall(P,M,x,z,-.117,-1,.0053,nickel)
        xx=seq(l+.012,h-.012,4)
        for a,b in zip(xx,xx[1:]):
            a+=.008;b-=.008;w=(b-a)*.209
            for bot,top in ((.853,1.393),(1.526,2.293)):
                path_rr(P,M,(a+w,b-w,bot,top),.044,-.057,.0042,rubber,9,7,19)
                path_rr(P,M,(a+w+.004,b-w-.004,bot+.004,top-.004),.04,-.059,.0017,nickel,7,7,19)
            for u in (a+.014,b-.014):
                for z in (1.03,1.37,1.451,1.528,2.271,2.347):onwall(P,M,u,z,-.057,-1,.0042,nickel)
            for f,g in ((a+.006,a+w-.009),(b-w+.009,b-.006)):
                strip(P,M,seq(f,g,3),[(.85,-.063),(.961,-.063)],nickel,True)
                for z in (.872,.937):onwall(P,M,(f+g)/2,z,-.065,-1,.0043,nickel)
            o=M(.5*(a+b),2.33,-.077)
            rod(P,o-Z*.012,o+Z*.101,.009,chrome,12)
            block(P,o,X,Z,-Y,.041,.063,.029,.006,steel,.002)
            fast(P,o+.015*Y,Y,.006)
        for x in xx[1:-1]:
            for z in (1.039,1.46,2.324):
                p=M(x,z,-.074);n=normal(M,x,z,True);t=Z.cross(n).normalized()
                block(P,p,t,n.cross(t),n,.069,.079,.011,.005,nickel,.002)
                rod(P,p-.048*Z,p+.048*Z,.009,steel,12,.002)
                for j in (-1,1):
                    for v in (-1,1):fast(P,p+j*.024*t+.024*v*Z+n*.006,n)
        # Gear cover and track
        xs=stations(l-.047,h+.046,.053,.014)
        strip(P,M,xs,[(2.375,-.078),(2.378,-.176),(2.385,-.189),(2.4,-.192),(2.548,-.192),(2.563,-.181),(2.568,-.152),(2.569,-.069)],ivory,True)
        for x in (xs[0],xs[-1]):
            p=M(x,2.473,-.134)
            block(P,p,Y,Z,X,.116,.18,.012,.009,ivory,.002)
        for z in (2.401,2.55):
            bead(P,M,xs,z,-.191,.0044,pale)
            for x in spaced(l+.009,h-.009,.209):onwall(P,M,x,z,-.194,-1,.0045)
        bead(P,M,xs,2.367,-.111,.011,steel)
        badge(P,M((l+h)*.5,2.469,-.196),-X,Z,'warning' if no else 'exit',.383,.08)
        block(P,M((l+h)*.5,2.369,-.145),X,Y,Z,.407,.034,.017,.009,glow,.004)
        P.finish()
entrances()
info('Sashes, door operators and thresholds')
# Headlining in the developed coordinates of the roof, with room for the wiring.
def lining(k,s,t,d=0):
    w,f,r=crownDims(t)
    scale=.937
    w*=scale;f=JCT[1]+(f-JCT[1])*.89;r=JCT[-1]+(r-JCT[-1])*.905
    v=V((*base(s,k,(w,f,r)),crownZ(t)-.09))
    if d:
        dx=lining(k,s+.001,t)-lining(k,s-.001,t)
        dt=lining(k,s,t+.0001)-lining(k,s,t-.0001)
        v+=d*k*dx.cross(dt).normalized()
    return v
def head(y):
    lo,hi=0.,1.
    for _ in range(25):
        mid=(lo+hi)*.5
        if crownDims(mid)[0]*.937>abs(y):lo=mid
        else:hi=mid
    return crownZ(mid)-.09
def canopy():
    P=Part('Ceiling  |  Pressed ivory inner roof')
    for k in (1,-1):
        ss=stations(-R,F,.24,.024)
        for z0,z1 in ((2.804,2.863),):
            for s0,s1 in ((-R,RA),(RA,FA),(FA,F)):
                sx=stations(s0,s1,.163,.019)
                bot=[side(k)(s,2.837 if s1==RA else z0,-.107 if s1==RA else -.069) for s in sx]
                P.grid([bot,[lining(k,s,0) for s in sx]],ceiling,k<0)
        old=None
        for t in seq(0,1,40):
            row=[]
            for s in ss:
                if t==1 and s<-JCT[-1]+.00001 and row:row.append(row[0])
                elif t==1 and s>JCT[1]+.00001:row.append(row[-1])
                else:row.append(P.vtx(lining(k,s,t)))
            if old:P.strip(old,row,ceiling,k<0)
            old=row
        tube(P,[lining(k,s,.01,.004) for s in ss],.009,ivory,12)
        for u in (.041,.337):
            tube(P,[lining(k,s,u,.004) for s in ss],.0055,pale,10)
            tube(P,[lining(k,s,u+.009,.006) for s in ss],.0043,ivory,10)
    for y in (0,-.375,.375):
        box(P,(.1,y,head(y)-.003),11.8,.043,.012,.018,ivory,.004)
        for j in (-1,1):rod(P,(-5.78,y+j*.019,head(y+j*.019)-.009),(5.94,y+j*.019,head(y+j*.019)-.009),.0037,pale,8)
        for x in spaced(-5.547,5.806,.305):pip(P,(x,y,head(y)-.009),-Z,.0041,ivory)
    P.finish()
    # Hoops run across each panel and continue partway down the clerestory.
    P=Part('Ceiling  |  Flanged transverse hoops')
    for x in seq(-5.552,5.716,13):
        pts=[lining(k,x,t) for k in (1,-1) for t in (seq(.005,1,54) if k==1 else seq(1,.005,54)[1:])]
        normals=[]
        for j,p in enumerate(pts):
            v=pts[min(j+1,len(pts)-1)]-pts[max(0,j-1)]
            normals.append(X.cross(v).normalized())
        rows=[]
        for dx,d in [(-.028,-.002),(-.027,.006),(-.022,.008),(-.018,.009),(-.016,.015),(-.013,.017),(.013,.017),(.016,.015),(.018,.009),(.022,.008),(.027,.006),(.028,-.002)]:
            rows.append([p+X*dx+n*d for p,n in zip(pts,normals)])
        P.grid(rows,ivory,True)
        for j in (4,19,37,54,71,89,104):pip(P,pts[j]+normals[j]*.017,normals[j],.0042,pale)
    P.finish()
    for k in (-1,1):
        P=Part(('Port' if k>0 else 'Door side')+'  |  Curved car cards')
        for i in range(7):
            if i in (2,6):continue
            x=-5.552+(i+.5)*11.268/13
            def C(u,v,d=.0):
                t=.188+v*1.04
                return lining(k,x+k*u,t,.008+d)
            xs=seq(-.388,.388,4)
            P.grid([[C(u,v) for u in xs] for v in seq(-.125,.125,23)],pale)
            printface(P,lambda u,v:C(u,v,.0024),'card'+str((i+(0 if k>0 else 2))%5),.753,.222,5,23)
            for j in (-1,1):
                tube(P,[C(u,j*.118,.0038) for u in xs],.0056,brass)
                tube(P,[C(j*.382,v,.0038) for v in seq(-.12,.12,18)],.0041,bronze)
        P.finish()
    # Two stagger-free strings of matching brass-ringed ceiling globes
    for k in (-1,1):
        P=Part('Ceiling  |  Opaline lamp')
        y=k*.541
        o=V((0,y,head(y)+.013))
        turned(P,o,-Z,[(.082,-.013),(.118,-.012),(.125,.019),(.123,.028),(.116,.032),(.114,.034),(.113,.04),(.109,.044),(.098,.045)],[ivory,ivory,ivory,pale,nickel,chrome,brass,steel],64)
        for r,z,w,m in ((.122,.027,.004,chrome),(.114,.033,.003,coal),(.11,.045,.004,chrome),(.102,.051,.0037,bronze)):
            circ(P,o-Z*z,Z,r,w,m,64)
        for a in ring(6):fast(P,o-Z*.028+.119*(cos(a)*X+sin(a)*Y),-Z,.0039,brass)
        turned(P,o,-Z,[(.095,.041),(.101,.051),(.101,.057),(.098,.068),(.094,.078),(.087,.089),(.079,.098),(.07,.105),(.062,.11),(.049,.115),(.04,.116),(.037,.114),(.033,.113),(0,.113)],[milk]*12+[white],72)
        base=P.finish()
        for j,x in enumerate(seq(-5.118,5.28,11)):
            ob=copy(base,'Ceiling  |  Globe %02d %s'%(j+1,'L' if k==1 else 'R'),(x,0,0))
        bpy.data.objects.remove(base,do_unlink=True)
canopy()
info('Vault and opaline globes')
def pad(P,o,a,b,w,h,r,thick,bulge=.013,warp=0,pleat=False,back=False):
    # Soft rolled edge, a slightly dished centre and a separate sewn welt.
    n=a.cross(b);o=V(o)
    def face(x,y,d):
        return o+a*x+b*y+n*(d+warp*((x/(w*.5))**2-.5))
    def loop(off,d):
        return [face(x,y,d) for x,y in rr(-w/2+off,w/2-off,-h/2+off,h/2-off,max(r-off,.002),8,12,8)]
    prof=[(.013,0),(.006,.003),(.002,.008),(0,.014),(0,thick*.69),(.001,thick*.78),(.004,thick*.856),(.008,thick*.923),(.014,thick*.97),(.024,thick)]
    lines=[]
    for u,d in prof:lines.append([P.vtx(p) for p in loop(u,d)])
    P.face(lines[0],welt,True,False)
    W=w/2-.024;H=h/2-.024
    edgepts=rr(-W,W,-H,H,max(.002,r-.024),8,12,8)
    for scale in [.94,.86,.77,.67,.56,.46,.36,.26,.16,.08]:
        row=[]
        for u,v in edgepts:
            x=u*scale;y=v*scale
            t=(1-(x/W)**2)*(1-(y/H)**2)
            d=thick+bulge*(1-(1-t)**3)-t*.002
            if pleat:d-=.0052*exp(-((x/.044)**2))*t
            row.append(P.vtx(face(x,y,d)))
        lines.append(row)
    lines.append([P.vtx(face(0,0,thick+bulge-.002-(.0052 if pleat else 0)))]*len(lines[0]))
    for q,s in zip(lines,lines[1:]):P.strip(q,s,vinyl,False,True)
    tube(P,loop(.0007,thick*.735),.0039 if not back else .003,welt,9,True)
    tube(P,loop(.0029,thick*.843),.00094,willow,7,True)
def seat(P,w=.704,legs=True):
    # Origin at floor under the seat back. Tubular frame swept over the top.
    L=w/2;H=.933
    B=(Z-.107*X).normalized();N=Y.cross(B)
    o=V((.021,0,.653))
    M=local(o,Y,B,N)
    block(P,o,Y,B,N,w,.505,.038,.062,oak,.006)
    for j in (-1,1):
        path_rr(P,M,(-L+.006,L-.006,-.246,.246),.056,j*.018,.0023,copper)
        for y in (-L+.035,L-.035):
            for z in (-.203,-.053,.201):fast(P,M(y,z,j*.019),j*N,.0062,chrome)
    pad(P,o+.018*N+.015*B,Y,B,w-.049,.444,.056,.081,.018,.016,True)
    pad(P,o-.018*N+.011*B,-Y,B,w-.098,.363,.047,.022,.007,.002,False,True)
    plinth(P,.247,0,.332,.485,w-.003,.053,.043,oak)
    plinth(P,.247,0,.354,.486,w,.008,.044,copper)
    pad(P,(.276,0,.357),-Y,X,w-.013,.441,.052,.093,.0144,.004,True)
    for j in (-1,1):
        y=j*(L-.044)
        block(P,(.222,y,.312),X,Z,-Y,.411,.047,.026,.019,steel,.003)
        y=j*(L+.005)
        rod(P,(.071,y,.332),(.005,y,.872),.0145,chrome,20)
        if legs:
            for x in (.087,.424):
                p=V((x,j*(L-.036),0))
                sole(P,p,.0155);rod(P,p,p+.334*Z,.0155,chrome,20)
                ferrule(P,p+Z*.291,Z,.0155)
            tube(P,[(.09,j*(L-.036),.114),(.113,j*(L-.036),.141),(.39,j*(L-.036),.284)],.009,steel,14)
        for z in (.371,.835):
            rod(P,(.071-(z-.332)*.12,y,z),(.071-(z-.332)*.12,y-j*.054,z),.017,nickel,16,.003)
        ferrule(P,(.071-.12*.034,y,.365),B,.015,.036)
    for x in (.1,.415):
        rod(P,(x,-L+.029,.286),(x,L-.029,.286),.0125,nickel,14)
    r=.088
    pts=[(.005,-L-.005,.841)]
    for j in (-1,1):
        for t in (seq(0,pi/2,12) if j<0 else seq(pi/2,0,12)):
            pts.append((.005-.01*sin(t),j*(L+.005-r+r*cos(t)),H-r+r*sin(t)))
    pts.append((.005,L+.005,.841))
    tube(P,pts,.015,chrome,20)
    for j in (-1,1):
        p=V((-.003,j*(L+.005-r+r*.712),H-r+r*.706))
        a=V((0,-j*.7,.7)).normalized()
        ferrule(P,p,a,.015,.029)
        rod(P,p,p-.034*V((0,j*.7,.7)),.013,nickel,16,.002)
        fast(P,p-.018*X,-X,.0047,chrome)
LEFT=[-5.633+.838*j for j in range(13)]
RIGHT=LEFT[:5]+[-.083+.833*j for j in range(5)]
def seating():
    P=Part('Seat  |  Oak, formed vinyl and polished tube')
    seat(P)
    base=P.finish()
    for k,xs in ((1,LEFT),(-1,RIGHT)):
        for i,x in enumerate(xs):
            copy(base,'Saloon  |  Row %02d  •  %s'%(i+1,'port' if k>0 else 'door side'),(x,k*.768,FL+.001))
    bpy.data.objects.remove(base,do_unlink=True)
    P=Part('Rear  |  Three-place curved end settee')
    box(P,(-6.338,0,1.09),.537,1.732,.362,.086,oak,.009)
    box(P,(-6.335,0,1.237),.556,1.75,.037,.077,copper,.007)
    box(P,(-6.335,0,.956),.545,1.745,.086,.09,steel,.005)
    for j in (-1,0,1):
        o=V((-6.658+abs(j)*.039,j*.559,1.565))
        u=V((.137*j,1,0)).normalized()
        n=u.cross(Z)
        block(P,o,u,Z,n,.556,.512,.042,.056,oak,.008)
        pad(P,o+n*.019,u,Z,.543,.488,.052,.093,.022,.013)
        pad(P,(-6.322,j*.552,1.257),-Y,X,.547,.526,.047,.093,.015,.004)
        for y in (-.24,.24):fast(P,(-6.069,j*.552+y,1.15),X,.006)
    tube(P,[(-6.54+.112*(v/.818)**2,v,1.845) for v in seq(-.817,.817,46)],.015,chrome,24)
    for j in (-1,0,1):rod(P,(-6.54+.112*abs(j),j*.816,1.844),(-6.574+.05*abs(j),j*.816,1.688),.014,chrome,16)
    P.finish()
    P=Part('Boarding  |  Longitudinal bench and return rail')
    x=4.468;w=1.021
    box(P,(x,-.88,1.078),w,.434,.341,.063,oak,.012)
    box(P,(x,-.88,.975),w+.006,.443,.118,.066,steel,.009)
    box(P,(x,-.88,1.239),w+.008,.452,.038,.068,copper,.007)
    pad(P,(x,-.864,1.256),-X,Y*-1,w,.458,.066,.096,.016,.004,True)
    B=(Z-.099*Y).normalized();N=(-X).cross(B)
    block(P,(x,-1.102,1.562),-X,B,N,w,.464,.042,.059,oak,.008)
    pad(P,(x,-1.086,1.567),-X,B,w-.019,.444,.059,.081,.018,.011,True)
    for j in (-1,1):
        x0=x+j*(w*.5+.01)
        for y in (-1.022,-.737):fast(P,(x0-j*.009,y,1.135),j*X,.006)
        pts=[(x0,-1.112,1.673),(x0,-1.058,1.666)]
        pts+=curve([(x0,-1.012,1.645),(x0,-.803,1.573),(x0,-.68,1.578),(x0,-.68,1.424)],18)
        pts.append(V((x0,-.68,1.213)))
        tube(P,pts,.0139,chrome,16)
        ferrule(P,pts[-1],Z,.014)
    P.finish()
seating()
info('Upholstery and settees')
def post(P,x,y,z,h,rad=.0165,foot=True):
    o=V((x,y,z))
    if foot:sole(P,o,rad)
    rod(P,o,(x,y,h),rad,chrome,24,.002)
    for elev in (z+.091,h-.072):
        ferrule(P,(x,y,elev),Z,rad,.026)
def strap(P,o):
    # Double stitched leather loop on a pivoting plated clip.
    ferrule(P,o,X,.017,.042,chrome)
    rod(P,o-.04*Z,o-.013*Z,.012,bronze,18)
    rod(P,o-.042*Z-.024*X,o-.042*Z+.024*X,.009,chrome,18,.002)
    pts=[(-.004,-.039),(-.004,-.095)]
    def curve2(a,b,c,d):
        for t in seq(0,1,14)[1:]:
            pts.append(tuple(bern(V(a),V(b),V(c),V(d),t)))
    curve2(pts[-1],(-.013,-.154),(-.071,-.161),(-.071,-.223))
    curve2(pts[-1],(-.071,-.261),(-.041,-.272),(0,-.272))
    pts.extend([(-y,z) for y,z in pts[-2::-1]])
    centers=[o+y*Y+z*Z for y,z in pts]
    loops=[];ed=[[],[]]
    for i,p in enumerate(centers):
        t=centers[min(i+1,len(pts)-1)]-centers[max(i-1,0)]
        n=t.normalized().cross(X)
        loops.append([P.vtx(p+X*a+n*b) for a,b in rr(-.014,.014,-.0026,.0026,.0019,3)])
        for k in (0,1):ed[k].append(p+(k*2-1)*X*.011+n*.0026)
    for a,b in zip(loops,loops[1:]):P.strip(a,b,leather,False,True)
    for line in ed:tube(P,line,.00059,flax,6)
    for k in (-1,1):
        block(P,o+k*.008*Y-.081*Z,X,Z,-Y,.034,.045,.003,.005,bronze,.001)
        for h in (.068,.092):pip(P,o+k*.01*Y-h*Z,k*Y,.0048,brass)
    rod(P,o-.246*Z-.063*Y,o-.246*Z+.063*Y,.011,oak,20,.004)
    for k in (-1,1):ferrule(P,o-.246*Z+k*.061*Y,Y,.011,.016,brass)
def handholds():
    for k in (-1,1):
        P=Part(('Port' if k>0 else 'Door side')+'  |  Standee rail, post tees and sockets')
        y=k*.377;top=2.951
        positions=(LEFT[:11:3] if k>0 else [RIGHT[j] for j in (0,4,5,8)])
        start=positions[0]-.099;end=5.32
        rod(P,(start-.017,y,top),(end,y,top),.015,chrome,22,.004)
        for x in (start,end-.02):
            ferrule(P,(x,y,top),X,.016,.033)
            ball(P,(x+(.018 if x>0 else -.018),y,top),.018,chrome)
        for x in positions+[end-.073]:
            aft=x in positions
            z=FL+.767 if aft else FL+.002
            post(P,x,y,z,top+.016,.0167,not aft)
            if aft:
                rod(P,(x,y,z+.022),(x,y+k*.052,z+.022),.014,chrome,20,.002)
                ferrule(P,(x,y,z+.022),Z,.0168,.04)
                for up in (.021,.099):fast(P,(x-.020,y,z+up),-X,.0047,chrome)
            else:
                ferrule(P,(x,y,1.776),Z,.017,.033)
            ferrule(P,(x,y,top),X,.0175,.059)
            h=head(y)
            rod(P,(x,y,top),(x,y,h-.003),.0129,nickel,20)
            turned(P,(x,y,h-.002),-Z,[(.041,-.004),(.041,.004),(.031,.008),(.022,.009),(.017,.016),(.016,.027),(.013,.028)],chrome,28)
            for j in (-1,1):pip(P,(x+j*.033,y,h-.007),-Z,.0034,steel)
            ferrule(P,(x,y,top+.037),Z,.013,.024)
        P.finish()
        P=Part(('Port' if k>0 else 'Door side')+'  |  Leather hand straps and bell cord')
        for x in [-5.057,-4.019,-2.73,-1.91,-1.053,-.277,.646,1.526,2.906]:
            if min(abs(x-v) for v in positions)>.133:strap(P,V((x,y,top)))
        for l,h,count in BAYS[k]:
            anchors=seq(l+.044,h-.044,count)
            for a,b in zip(anchors,anchors[1:]):
                pts=[(x,k*1.037,2.345-.028*sin(pi*(x-a)/(b-a))) for x in seq(a,b,14)]
                tube(P,pts,.0032,flax,9)
            for x in anchors:
                o=V((x,k*1.037,2.345))
                rod(P,o+.014*k*Y,o+.093*k*Y,.005,nickel,12)
                circ(P,o,X,.012,.003,brass,16)
                turned(P,o+.075*k*Y,Y*k,[(.005,0),(.008,.01),(.015,.013),(.015,.017)],nickel,16)
        P.finish()
    # Swept grab returns guarding the step wells.
    for i,(a,b) in enumerate(DOORS):
        P=Part(('Boarding' if i else 'Centre exit')+'  |  Vestibule rails')
        for x in (a-.036,b+.039):
            if x>6.35:continue
            p=V((x,-.812,FL+.002))
            post(P,x,p.y,p.z,2.326,.015)
            pts=[p+1.404*Z]
            for t in seq(0,pi/2,12):pts.append(V((x,p.y-.101*(1-cos(t)),2.326+.101*sin(t))))
            pts.append(V((x,-1.025,2.427)))
            tube(P,pts,.015,chrome,18)
            for z in (1.043,1.74,2.17):
                rod(P,(x,p.y,z),(x,-1.086,z),.0112,chrome,16)
                ferrule(P,(x,p.y,z),Z,.015)
            if not i:
                block(P,(x,-.966,1.361),Y,Z,X,.216,.528,.026,.028,oak,.004)
                block(P,(x,-.966,1.361),Y,Z,X,.184,.498,.029,.024,sage,.004)
        P.finish()
handholds()
info('Handholds and signalling cord')
# Front vestibule
def service(P,o,u,w,h,m=sage):
    """A flush access door with bead, two pinned hinges and drop catch."""
    o=V(o);n=u.cross(Z);A=local(o,u,Z,n)
    block(P,o,u,Z,n,w,h,.01,.024,coal,.001)
    block(P,o+.004*n,u,Z,n,w-.011,h-.011,.012,.021,m,.002)
    path_rr(P,A,(-w/2+.008,w/2-.008,-h/2+.008,h/2-.008),.019,.009,.0021,edge)
    for j in (-1,1):
        p=A(-w/2,j*(h/2-.057),.011)
        block(P,p,u,Z,n,.036,.052,.006,.006,steel,.001)
        rod(P,p-.029*Z,p+.029*Z,.0061,nickel,16,.001)
        for k in (-1,1):fast(P,p+.003*n+k*.012*u,n,.0035)
    p=A(w/2-.035,.013,.012)
    block(P,p,u,Z,n,.027,.092,.006,.011,nickel,.0015)
    for j in (-1,1):fast(P,p+.003*n+j*.033*Z,n,.0037)
    turned(P,p,n,[(.011,0),(.011,.006),(.007,.01),(.007,.023)],chrome,20)
    rod(P,p+n*.022,p+n*.029-.034*Z,.008,chrome,18,.003)
    for j in (-1,1):
        for k in (-1,1):fast(P,A(j*(.5*w-.021),k*(.5*h-.021),.0098),n,.0039,m)
def meter(P,o,a,b,key,angle,r=.051):
    o=V(o);n=a.cross(b);sc=r/.051
    turned(P,o,n,[(r+.006,-.003),(r+.006,.006),(r+.005,.011),(r+.003,.014),(r+.001,.015),(r,.014),(r-.001,.006)],coal,72,closed=True)
    circ(P,o+n*.013,n,r+.003,.0018,chrome,64)
    circ(P,o+n*.009,n,r-.001,.0012,bronze,64)
    discprint(P,local(o+n*.0045,a,b,n),'meter'+str(key),r)
    t=a*sin(angle)+b*cos(angle);v=a*cos(angle)-b*sin(angle)
    p=o+n*.007
    P.face([P.vtx(p+(u*v+y*t)*sc) for u,y in [(-.002,-.011),(.002,-.011),(.0021,.004),(.0004,.041),(-.0004,.041),(-.0021,.004)]],coal,sm=False)
    turned(P,p,n,[(.0044,-.0009),(.0044,.001),(.0034,.002),(.0024,.0026)],brass,24)
    pip(P,p+n*.002,n,.0024,coal)
    turned(P,o,n,[(r-.001,.011),(r*.6,.013),(0,.0138)],dialglass,56,cap=False)
def switchbank(P,o,a,b):
    n=a.cross(b);M=local(o,a,b,n)
    printface(P,local(o+n*.001,a,b,n),'switch',.311,.086)
    for i,u in enumerate(seq(-.1296,.1296,5)):
        p=M(u,-.002,.0016)
        turned(P,p,n,[(.0154,0),(.016,.0014),(.0151,.0039),(.012,.005)],[steel,nickel,steel],28)
        if i in (0,1,4):
            turned(P,p,n,[(.012,.004),(.012,.008),(.01,.01)],nickel,6,flat=True)
            t=(n+(.6 if i==0 else -.58)*b).normalized()
            rod(P,p+.007*n,p+.007*n+t*.026,.0039,chrome,16)
            turned(P,p+t*.017+n*.007,t,[(.005,0),(.006,.003),(.007,.0125),(.006,.016),(.004,.017),(0,.0174)],bak,17)
        else:
            turned(P,p,n,[(.012,.005),(.013,.007),(.012,.012),(.011,.014)],bronze,24)
            pip(P,p+.013*n,n,.011,amber if i in (2,3) else ruby,.009,24)
def nacelle(P,y,w,h,kind):
    z=1.878 if kind=='twin' else 1.856
    shape=(.025,.025,.048,.048)
    # Horizontal sections taper inwards, leaving sloped faces for the dials.
    def loft(s,v,q):
        return V((6.43+q*(1-1.72*v),y+s,z+v))
    bounds=(-w*.5,w*.5,-.104,h*.5)
    loops=[]
    for off,d in ((.016,-.181),(.006,-.18),(.0015,-.176),(0,-.17),(0,.17),(.0015,.176),(.006,.18),(.016,.181)):
        rings=[P.vtx(loft(s,v,d)) for s,v in rr(*inset(bounds,off),expand(shape,-off),9,1,1)]
        if loops:P.strip(loops[-1],rings,sage,False,True)
        loops.append(rings)
    P.face(loops[0],sage,True,False);P.face(loops[-1],sage,sm=False)
    for j in (-1,1):
        p=loft(0,0,j*.181)
        a=j*Y;b=(Z-j*.31132*X).normalized();n=a.cross(b)
        w0=w-.05;h0=h-.049
        block(P,p+n*.002,a,b,n,w0+.005,h0+.006,.005,.016,edge,.0019)
        block(P,p+n*.005,a,b,n,w0,h0,.004,.014,coal,.0013)
        p+=n*.007
        for u in (-1,1):
            for v in (-1,1):fast(P,p+a*u*(w0/2-.012)+v*b*(h0/2-.011),n,.00325)
        if kind=='twin':
            for i in (0,1):meter(P,p+(i-.5)*.135*a,a,b,i,(-1.96,.79)[i],.052)
            fast(P,p-b*.057,n,.0037)
        elif kind=='single':meter(P,p,a,b,2,-.75,.044)
        else:switchbank(P,p,a,b)
def drivingdesk():
    P=Part('Motorman  |  Front locker and curved green dash')
    # The front contour pulls back under the quarter glasses.
    def shell(u,v,d):
        return V((6.377+v-(.238*abs(u)**3.08)*smooth((v+.08)/.447),u,d))
    def kurve(w,a,b,profile):
        rows=[]
        for off,z in profile:
            row=[P.vtx(shell(u,v,z)) for u,v in rr(-w+off,w-off,a+off,b-off,.097-off,14,54,12)]
            if rows:P.strip(rows[-1],row,sage,True,True)
            rows.append(row)
        P.face(rows[0],edge,False,False);P.face(rows[-1],sage,True,False)
    kurve(.914,.003,.458,[(.018,FL+.001),(.008,.916),(.002,.925),(0,.938),(0,1.704),(.004,1.736),(.012,1.746)])
    kurve(.925,-.208,.421,[(.042,1.592),(.021,1.597),(.008,1.606),(0,1.627),(0,1.752),(.003,1.765),(.015,1.778),(.033,1.785)])
    for z in (1.633,1.747):
        tube(P,[shell(u,v,z) for u,v in rr(-.926,.926,-.209,.422,.096,13,58,8)],.0041,edge if z<1.7 else sage,12,True)
    for y,w in ((.724,.323),(-.118,.383),(-.592,.513)):
        service(P,(6.377,y,1.261),-Y,w,.573)
    for u in (-.874,-.337,.094,.543,.872):
        for z in seq(.945,1.569,6):fast(P,(6.379,u,z),-X,.0047,sage)
    for z in (1.63,1.746):
        for y in seq(-.819,.819,10):fast(P,(6.168,y,z),-X,.0043,sage)
    for j in (-1,1):
        block(P,(6.175,.31+j*.238,1.547),Y,Z,X,.035,.108,.081,.014,sage,.003)
        rod(P,(6.141,.31+j*.238,1.498),(6.384,.31+j*.238,1.427),.011,steel,14)
    rod(P,(6.126,.061,1.517),(6.126,.561,1.517),.012,chrome,20)
    for y in (-.71,-.566,-.422):
        for j in range(6):
            block(P,(6.168,y,1.659+j*.012),-Y,Z,-X,.106,.0052,.003,.0023,edge,.0006)
    badge(P,(6.166,.306,1.686),-Y,Z,'number',.186,.062,brass)
    badge(P,(6.165,-.142,1.700),-Y,Z,'selector',.222,.035,steel)
    for y in seq(-.058,-.226,3):
        p=V((6.166,y,1.66))
        turned(P,p,-X,[(.014,0),(.014,.004),(.012,.006),(.01,.008)],chrome,21)
        rod(P,p-.007*X,p-.022*X,.009,coal,16,.002)
        pip(P,p-.021*X,-X,.008,ruby if y<-.2 else ivory)
    for y in (-.789,.794):
        turned(P,(6.165,y,1.694),-X,[(.021,0),(.021,.004),(.013,.009),(.013,.017),(.018,.021),(.018,.031),(.017,.034)],nickel,28)
        pip(P,(6.129,y,1.694),-X,.015,bak)
    P.finish()
    P=Part('Motorman  |  Instrument binnacles, dials and switches')
    nacelle(P,.285,.351,.19,'twin')
    nacelle(P,-.227,.415,.151,'switch')
    nacelle(P,-.539,.192,.164,'single')
    # Slim demister slots in the shelf
    for k in (-1,1):
        for y in seq(.101,.513,16):
            box(P,(6.674-.154*y**3,k*y,1.785),.063,.008,.003,.003,edge,.001)
    P.finish()
def motorseat():
    P=Part('Motorman  |  Column seat and adjustment screw')
    x=5.635;y=.297
    o=V((x,y,FL+.002))
    turned(P,o,Z,[(.146,0),(.15,.004),(.151,.009),(.148,.016),(.132,.021),(.11,.025),(.083,.036),(.071,.054),(.064,.096),(.06,.204),(.06,.261),(.064,.265),(.064,.279),(.061,.282)],sage,56)
    circ(P,o+.017*Z,Z,.141,.004,nickel)
    for a in ring(6):bolt(P,o+.02*Z+.125*(cos(a)*X+sin(a)*Y),Z,.008)
    turned(P,o,Z,[(.053,.28),(.052,.285),(.047,.29),(.047,.338),(.068,.343),(.088,.354),(.092,.379)],chrome,42)
    rod(P,o+.315*Z,o+.315*Z-.192*Y,.008,nickel,18)
    ball(P,o+Z*.315-Y*.192,.021,bak)
    box(P,(x,y,1.293),.377,.372,.064,.073,steel,.009)
    box(P,(x,y,1.319),.396,.391,.024,.081,chrome,.007)
    pad(P,(x,y,1.329),X,Y,.402,.403,.09,.092,.018,.002)
    B=(Z-.138*X).normalized();N=Y.cross(B)
    p=V((x-.236,y,1.623))
    pad(P,p+.004*N,Y,B,.337,.308,.057,.071,.014,.008)
    pad(P,p+.006*N,-Y,B,.342,.314,.06,.029,.011,-.007)
    for k in (-1,1):
        y0=y+k*.127
        pts=[(x-.026,y0,1.278),(x-.179,y0,1.278)]
        pts+=curve([(x-.18,y0,1.278),(x-.247,y0,1.278),(x-.239,y0,1.359),(x-.242,y0,1.384)],12)
        pts.append((x-.267,y0,1.512))
        tube(P,pts,.0117,chrome,16)
        ferrule(P,(x-.26,y0,1.479),B,.012,.042)
        rod(P,pts[-1],(x-.191,y0,1.511),.0123,nickel,17)
        for z in (-.107,.107):fast(P,p-.032*N+k*.124*Y+B*z,-N,.0059,brass)
    P.finish()
def pedals():
    P=Part('Motorman  |  Deadman, service brake, power and gong')
    box(P,(6.122,.303,.926),.464,.574,.028,.037,steel,.006)
    box(P,(6.122,.303,.94),.446,.552,.012,.032,rubber,.002)
    for x in [5.93,6.297]:
        for y in seq(.045,.562,4):fast(P,(x,y,.946),Z,.0045)
    for i,(y,w,slope) in enumerate([(.491,.113,.273),(.298,.105,.448),(.111,.091,.36)]):
        u=V((cos(slope),0,sin(slope)))
        n=u.cross(Y)
        p=V((6.112,y,.976))+.105*u
        rod(P,(6.112,y-.06,.971),(6.112,y+.06,.971),.016,chrome,18,.003)
        for k in (-1,1):
            q=V((6.113,y+k*w*.44,.965))
            block(P,q,X,Z,-Y,.061,.038,.012,.015,steel,.002)
            fast(P,q+k*.007*Y,k*Y,.009)
            rod(P,p+.084*u+k*w*.31*Y,p+.084*u+k*w*.31*Y-.098*Z,.009,steel,16)
        block(P,p,u,Y,n,.222,w,.02,.023,nickel,.003)
        block(P,p+n*.015,u,Y,n,.208,w-.01,.014,.017,rubber,.003)
        for j in seq(-.085,.085,12):
            rod(P,p+n*.022+j*u-Y*(w*.39),p+n*.022+j*u+Y*(w*.39),.0038,flute,8)
        for j in (-1,1):fast(P,p+n*.023+j*.076*u,n,.0046,steel)
    box(P,(6.323,.304,1.589),.051,.294,.014,.006,steel,.002)
    box(P,(6.308,.304,1.582),.018,.266,.007,.007,glow,.002)
    for k in range(12):box(P,(5.938+.011*k,.31,.948),.007,.413,.006,.003,flute,.001)
    turned(P,(5.949,.503,.954),Z,[(.047,0),(.047,.009),(.033,.016),(.026,.021),(.015,.041),(.016,.058),(.034,.065),(.035,.075),(.031,.079)],brass,30)
    for r in (.009,.016,.023):circ(P,(5.949,.503,1.033),Z,r,.0014,bronze)
    P.finish()
drivingdesk();motorseat();pedals()
info('Dash, seat and treadles')
def visors():
    P=Part('Cab  |  Green visors, pivots and roller clamps')
    for k in (-1,1):
        a=V((-.205*k,1,0)).normalized()
        b=V((-.166,-.034*k,1)).normalized()
        n=a.cross(b)
        o=V((6.586,k*.483,2.494))
        block(P,o,a,b,n,.752,.193,.009,.029,kelly,.003)
        for u in (-.348,0,.348):
            for j in (-1,1):
                q=o+u*a+j*.078*b
                fast(P,q+.0046*n,n,.0047,brass);pip(P,q-.0046*n,-n,.0042,nickel)
        rod(P,o-.34*a+.102*b,o+.34*a+.102*b,.006,chrome,14)
        for u in (-.271,.271):
            p=o+u*a+.101*b
            rod(P,p-.029*a,p+.029*a,.0119,nickel,22,.002)
            block(P,p-.012*b,a,b,n,.042,.046,.018,.006,steel,.002)
            fast(P,p-.017*b+.01*n,n,.005)
            q=endface(1)(p.y,2.672,-.116)
            rod(P,p,q,.0081,chrome,17)
            block(P,q,Y,Z,X,.052,.039,.026,.008,nickel,.003)
            for j in (-1,1):fast(P,q+.016*j*Y-.013*X,-X,.0041)
    P.finish()
def brakevalve(P,o):
    o=V(o)
    turned(P,o,Z,[(.088,-.005),(.092,.004),(.092,.012),(.086,.017),(.077,.017),(.074,.023),(.073,.045),(.069,.052),(.062,.054),(.062,.063),(.054,.067)],[coal,coal,steel,brass,coal,coal,bak,bak,bronze,brass],48)
    for a in ring(6):
        p=o+.082*(X*cos(a)+Y*sin(a))+.017*Z
        fast(P,p,Z,.0057,brass)
    turned(P,o,Z,[(.052,.059),(.055,.068),(.054,.073),(.05,.078),(.042,.08),(.036,.089),(.033,.104),(.033,.116),(.036,.118),(.036,.124),(.033,.127),(.028,.131),(.028,.152),(.023,.161),(.016,.164)],brass,56)
    for z,r in ((.084,.041),(.111,.033),(.148,.028)):circ(P,o+Z*z,Z,r,.0022,bronze)
    p=o+.169*Z;u=V((-.43,-.903,0))
    q=p+u*.176
    ball(P,p,.024,brass,28,18)
    turned(P,p,u,[(.017,.011),(.016,.027),(.013,.032),(.0115,.134),(.013,.141),(.014,.162),(.014,.175)],brass,26)
    ball(P,q,.019,brass,24,16)
    turned(P,q,Z,[(.018,-.008),(.018,.014),(.015,.021),(.012,.023),(.012,.047),(.018,.052)],brass,24)
    ball(P,q+.074*Z,.032,bak,32,24)
    for j in (-1,1):fast(P,q+j*.018*X,j*X,.0048,brass)
def stick(P,o,h,angle):
    o=V(o)
    turned(P,o,Z,[(.043,-.002),(.045,.004),(.042,.008),(.033,.01),(.03,.014),(.028,.027),(.03,.051),(.026,.061),(.018,.064)],bak,32)
    for z,r in ((.008,.04),(.022,.029),(.05,.03)):circ(P,o+z*Z,Z,r,.002,nickel,24)
    axis=V((sin(angle),0,cos(angle)));p=o+.051*Z
    turned(P,p,axis,[(.015,0),(.013,.025),(.009,h-.035),(.012,h-.027),(.012,h-.018)],coal,24)
    ball(P,p+axis*h,.026,bak,28,18)
    for a in ring(4):fast(P,o+.036*(X*cos(a)+Y*sin(a))+.01*Z,Z,.0036)
def controls():
    P=Part('Cab  |  Left control pedestal and reverser')
    plinth(P,5.803,.842,1.294,1.175,.507,.765,.098,sage)
    plinth(P,5.803,.842,.944,1.18,.519,.062,.099,edge)
    box(P,(5.784,.842,1.657),1.176,.522,.126,.098,sage,.024)
    box(P,(5.784,.842,1.721),1.177,.524,.016,.099,edge,.006)
    box(P,(5.784,.842,1.743),1.176,.526,.035,.1,sage,.008)
    for x in (5.563,6.041):service(P,(x,.588,1.279),X,.421,.563)
    box(P,(5.971,.82,1.777),.556,.484,.054,.068,sage,.014)
    M=local((5.971,.82,1.804),X,Y,Z)
    path_rr(P,M,(-.255,.255,-.222,.222),.053,.001,.0029,bronze,10)
    for x in (-.236,.236):
        for y in (-.187,.187):fast(P,M(x,y,.001),Z,.0058,chrome)
    brakevalve(P,(5.931,.918,1.804))
    stick(P,(6.187,.626,1.803),.144,.077)
    stick(P,(6.016,.641,1.803),.104,-.206)
    # Position quadrant, toggles and hand-operated cutout.
    o=V((5.833,.679,1.805))
    box(P,o,.132,.148,.008,.019,coal,.002)
    arc=[o+.095*X+.006*Z+.118*(-cos(t)*X+sin(t)*Y) for t in seq(-.53,.53,30)]
    tube(P,arc,.006,bak,12)
    for t in seq(-.46,.46,9):
        d=-cos(t)*X+sin(t)*Y
        rod(P,o+.095*X+.006*Z+d*.135,o+.095*X+.006*Z+d*.144,.0015,brass,7)
    rod(P,o+.005*Z,o-.038*X+.073*Z,.009,chrome,16)
    rod(P,o-.038*X+.071*Z-.025*Y,o-.038*X+.071*Z+.025*Y,.012,bak,18,.003)
    badge(P,o-.066*X+.006*Z,-Y,X,'key',.121,.023)
    for x in (5.492,5.564,5.636):
        p=V((x,.714,1.76))
        turned(P,p,Z,[(.025,0),(.024,.004),(.021,.009),(.015,.011)],steel,22)
        q=p+Z*.041-X*.019;rod(P,p,q,.005,chrome,16)
        ball(P,q,.011,coal)
    # Contoured partition under the cab stanchion.
    o=V((5.244,.742,1.267))
    block(P,o,-Y,Z,-X,.691,.69,.087,.069,sage,.011)
    block(P,o-.043*X,-Y,Z,-X,.565,.545,.009,.048,edge,.002)
    block(P,o-.048*X,-Y,Z,-X,.556,.536,.013,.046,sage,.002)
    plate=o-.057*X+.065*Z
    turned(P,plate,-X,[(.092,0),(.092,.003),(.088,.006)],brass,72)
    discprint(P,local(plate-.0061*X,-Y,Z,-X),'logo',.087)
    for j in (-1,1):
        for k in (-1,1):fast(P,o-.056*X+.241*j*Y+.224*k*Z,-X,.0054,nickel)
    badge(P,o-.056*X-Z*.13,-Y,Z,'transfer',.274,.102,brass)
    for z in (1.009,1.605):
        rod(P,(5.247,.377,z),(5.247,1.125,z),.016,chrome,20)
        ferrule(P,(5.247,.377,z),Z,.0167,.043)
        ferrule(P,(5.247,1.101,z),Y,.0167,.033)
    # Shallow wind deflector behind controls
    rod(P,(5.247,.377,1.886),(5.247,1.107,1.886),.011,chrome,18)
    block(P,(5.247,.74,1.755),Y,Z,X,.688,.251,.004,.024,dialglass,.001)
    for y in (.395,1.081):rod(P,(5.247,y,1.601),(5.247,y,1.885),.009,nickel,15)
    for z in (1.63,1.886):ferrule(P,(5.247,.377,z),Z,.0167,.033)
    P.finish()
def farebox():
    P=Part('Boarding  |  Fare register, coin inspection glass and till')
    x,y=5.507,-.314
    box(P,(x,y,.93),.285,.266,.038,.049,steel,.007)
    for j in (-1,1):
        for k in (-1,1):bolt(P,(x+.109*j,y+.103*k,.949),Z,.009)
    turned(P,(x,y,.939),Z,[(.112,0),(.11,.021),(.095,.032),(.062,.068),(.058,.123),(.058,.306),(.072,.321),(.081,.329),(.084,.341)],sage,40)
    circ(P,(x,y,1.046),Z,.059,.004,chrome)
    box(P,(x,y,1.273),.254,.232,.047,.048,steel,.007)
    box(P,(x,y,1.429),.258,.237,.306,.048,sage,.01)
    box(P,(x,y,1.569),.265,.244,.034,.048,nickel,.006)
    service(P,(x,y-.119,1.425),X,.177,.204,edge)
    badge(P,(x-.13,y,1.451),-Y,Z,'cash',.157,.056,brass)
    for z in (1.36,1.371,1.382):
        block(P,(x-.13,y,z),-Y,Z,-X,.092,.006,.004,.002,coal)
    # The inspection compartment is open between the four metal corner posts.
    box(P,(x,y,1.665),.216,.21,.155,.026,dialglass,.003)
    for j in (-1,1):
        for k in (-1,1):
            p=V((x+.1*j,y+.095*k,1.582))
            rod(P,p,p+.171*Z,.0098,chrome,17)
            for z in (.009,.151):ferrule(P,p+z*Z,Z,.0098,.015,brass)
    b=V((0,1,-.147)).normalized()
    block(P,(x,y,1.614),X,b,X.cross(b),.197,.181,.011,.012,coal,.003)
    for dx,dy in ((.038,-.042),(-.013,.024),(-.047,-.011)):
        turned(P,(x+dx,y+dy,1.62-dy*.147),X.cross(b),[(.012,0),(.012,.0025),(.0118,.003)],brass,25)
    box(P,(x,y,1.754),.267,.249,.035,.044,bronze,.005)
    box(P,(x,y,1.773),.265,.245,.022,.044,brass,.005)
    box(P,(x,y,1.784),.187,.136,.006,.039,coal,.003)
    M=local((x,y,1.786),X,Y,Z)
    path_rr(P,M,(-.095,.095,-.071,.071),.039,0,.005,brass)
    for j in (-1,1):
        for k in (-1,1):fast(P,M(.105*j,.088*k,-.002),Z,.0045,bronze)
    box(P,(x,y+.041,1.79),.161,.039,.01,.008,steel,.002)
    box(P,(x,y+.041,1.795),.113,.007,.003,.003,rubber,.001)
    q=V((x,y+.121,1.523))
    rod(P,q,q+.041*Y,.011,brass,18)
    rod(P,q+.041*Y,q+.041*Y-.081*X,.008,chrome,15)
    rod(P,q+.041*Y-.081*X,q+.088*Y-.081*X,.011,bak,18,.004)
    P.finish()
visors();controls();farebox()
info('Cab accessories and fare register')
def viewport(inside=False):
    for area in bpy.context.screen.areas:
        if area.type!='VIEW_3D':continue
        s=area.spaces.active;s.lens=42 if inside else 57;s.clip_start=.008;s.clip_end=300
        v=s.region_3d
        v.view_perspective='PERSP'
        v.view_location=(5.77,0,1.81) if inside else (0,0,2.001)
        v.view_distance=6.83 if inside else 15.9
        v.view_rotation=(V((1,0,-.048)) if inside else V((-16,20,-4.65))).to_track_quat('-Z','Y')
        s.shading.type='MATERIAL';s.shading.studio_light='studio.exr';s.overlay.show_overlays=False
        s.shading.studiolight_background_alpha=.01;s.shading.studiolight_intensity=1.08
        s.shading.studiolight_rotate_z=.7
    bpy.ops.object.select_all(action='DESELECT')
def appendcoll(name,filename):
    with bpy.data.libraries.load(str(ROOT/filename),link=False) as (src,dst):
        dst.collections=[name]
    return dst.collections[0]
def save(file):
    bpy.context.view_layer.update()
    bpy.ops.outliner.orphans_purge(do_recursive=True)
    bpy.ops.file.pack_all()
    assert all(i.packed_file for i in bpy.data.images if i.type=='IMAGE')
    assert all(not lib.users_id for lib in bpy.data.libraries)
    assert all(not o.library and o.type=="MESH" and not o.data.library for o in scene.objects)
    info(file,len(scene.objects),sum(len(o.data.loop_triangles) for o in scene.objects),'triangles',len(bpy.data.images),'packed images')
    bpy.ops.wm.save_as_mainfile(filepath=str(file),compress='draft' not in ARGS)
def output():
    for ob in saloon.objects:
        assert not ob.data.validate(verbose=True,clean_customdata=False),ob.name
    viewport(True)
    if 'draft' not in ARGS:save(ROOT/'interior.blend')
    ext=appendcoll('Exterior','exterior.blend')
    scene.collection.children.link(ext)
    group=bpy.data.collections.new('Wheels');scene.collection.children.link(group)
    item=appendcoll('Wheel','wheel_unit.blend')
    group.children.link(item);item.name='Wheel  |  Front'
    second=bpy.data.collections.new('Wheel  |  Rear')
    group.children.link(second)
    for o in item.all_objects:
        assert o.type=='MESH' and o.parent is None
        r=o.copy();second.objects.link(r)
        o.location.x+=3.467;r.location.x-=3.467
    assert len(group.all_objects)==108
    viewport()
    if 'draft' in ARGS:save(WORK/'study.blend');return
    save(ROOT/'car.blend')
    ok=bpy.ops.export_scene.gltf(filepath=str(ROOT/'car.glb'),export_format='GLB',
        use_selection=False,export_apply=False,export_hierarchy_full_collections=True,export_lights=False,export_cameras=False,
        export_animations=False,export_materials='EXPORT',export_normals=True,export_texcoords=True,
        export_yup=True,export_image_format='AUTO',export_extras=False)
    assert ok=={'FINISHED'}
    info('Vehicle exported')
output()
