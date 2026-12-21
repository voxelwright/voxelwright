"""Street railway car 1051 • coachwork, end fittings and current collector.
Blender 4.2 LTS, metric. Pass -- OUTPUT for the vehicle build directory.
Optional draft builds the study copy with no GLB. All lettering is solid geometry.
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
WORK=ROOT/'ext_work'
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
scene.world.node_tree.nodes['Background'].inputs[0].default_value=(.4,.42,.455,1)
ext=bpy.data.collections.new('Exterior')
scene.collection.children.link(ext)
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
ruby=paint('01   Oxblood  /  coach enamel','780719',.198,.19,.38,texture='enamel')
ivory=paint('02   Custard  /  coach enamel','F9D8AA',.213,.082,.38,texture='enamel')
rubyedge=paint('03   Cranberry  /  rolled returns','680918',.285,.145,.32)
cream=paint('04   Biscuit  /  inner returns','D6B994',.348,.075,.21)
pin=paint('05   Ochre  /  lining enamel','F7BD56',.29,.38,.27)
gold=paint('06   Leaf gold  /  car number','FFC866',.28,.47,.27)
shade=paint('07   Umber  /  shadow line','4A160D',.32,.12,.1)
chrome=paint('08   Chrome plate  /  bright','E7E5E2',.155,.958,.21)
alum=paint('09   Hairline  /  stainless steel','CDCAC9',.322,.84,.18,texture='grain')
nickel=paint('10   Satin  /  nickel','D5D2CE',.244,.86,.19)
steel=paint('11   Steel  /  burnished','77716D',.322,.86,.09)
iron=paint('12   Graphite  /  cast iron','24232A',.38,.58,.1,texture='cast')
black=paint('13   Japan black  /  pole','201F22',.266,.59,.18)
rubber=paint('14   Vulcanized  /  glazing seal','19161A',.426,.055)
groove=paint('15   Shadow  /  deep kerf','0E0D0F',.55,.125)
lining=paint('16   Bitumen  /  belly','292627',.572,.21,texture='cast')
panelseam=paint('17   Red  /  panel edges','520914',.341,.12)
palejoint=paint('18   Stone  /  lap joint','A27C58',.355,.13)
roll=paint('19   Carbon  /  destination blind','19191C',.51,.03,texture='cast')
legend=paint('20   Ecru  /  block print','FFF1CF',.41,.06,.0,'FFE3B7',.23)
glass=paint('21   Smoke  /  plate glass','364340',.082,.52,.19,alpha=.175)
quarter=paint('22   Bronze  /  standee light','534D39',.118,.42,.22,alpha=.32)
dome=paint('23   Clear  /  lamp glass','3C3935',.079,.55,.17,alpha=.068)
amber=paint('24   Flashed amber  /  prismatic','FF8209',.143,.3,.53,'FF6101',.55)
amber_dark=paint('25   Flashed amber  /  edge','983204',.185,.29,.33,'CE3600',.14)
redlens=paint('26   Stop ruby  /  prismatic','EC0B0D',.147,.28,.52,'FF0304',1.01)
reddark=paint('27   Stop ruby  /  edge','990514',.19,.3,.42,'E80007',.31)
white=paint('28   Incandescent  /  tungsten','FFF1DA',.21,.18,.2,'FFCF94',23.6)
mirror=paint('29   Silvered  /  headlamp','F7E3CB',.182,.85,.26,'FFBF85',.27)
flute=paint('30   Crown glass  /  diffuser','FFEECE',.119,.65,.29,'FFF5DF',.37,alpha=.64)
bronze=paint('31   Contact  /  bronze','AE7941',.31,.79,.13)
# A thin pane needs equal transmission from either face. Store a simple PBR
# fallback in the same material for glTF viewers independent of Cycles.
def thin(m,col,facing,rim):
    nt=m.node_tree; nd=nt.nodes; link=nt.links.new
    def node(k,x,y):
        a=nd.new(k);a.location=x,y;return a
    bs=nd.get('Principled BSDF');bs.location=(0,-440)
    tr=node('ShaderNodeBsdfTransparent',-235,210)
    tr.inputs[0].default_value=(*col,1)
    gl=node('ShaderNodeBsdfAnisotropic',-250,36)
    gl.inputs['Color'].default_value=(.94,.95,.96,1)
    gl.inputs['Roughness'].default_value=.044
    wg=node('ShaderNodeLayerWeight',-683,425)
    wg.inputs[0].default_value=.52
    r=node('ShaderNodeMapRange',-405,491)
    r.inputs[3].default_value=facing;r.inputs[4].default_value=rim
    link(wg.outputs['Fresnel'],r.inputs[0])
    q=node('ShaderNodeMixShader',45,262)
    link(r.outputs[0],q.inputs[0]);link(tr.outputs[0],q.inputs[1]);link(gl.outputs[0],q.inputs[2])
    # Use separate renderer targets so the file can be appended to another
    # scene and exported with Blender's standard glTF exporter unchanged.
    out=nd.get('Material Output');out.location=(359,-448)
    link(bs.outputs[0],out.inputs[0]);out.target='ALL';out.is_active_output=True
    out.label='Material preview / glTF'
    cy=node('ShaderNodeOutputMaterial',356,270);cy.target='CYCLES';cy.is_active_output=True
    cy.label='Cycles / two-sided plate'
    link(q.outputs[0],cy.inputs[0])
    out.is_active_output=True
    assert nt.get_output_node('CYCLES')==cy and nt.get_output_node('ALL')==out
thin(glass,(.862,.894,.897),.010,.34)
thin(quarter,(.716,.682,.612),.034,.58)
thin(dome,(.939,.922,.893),.026,.67)
# Mesh accumulation keeps the Outliner in assemblies. Winding follows the
# surface coordinates or the positive axis of a turned part.
class Part:
    def __init__(self,name):
        self.name=name;self.v=[];self.f=[];self.mat=[];self.slots=[];self.smooth=[];self.n={}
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
        if alum in self.slots and len(self.slots)>1:
            # Isolate textured stainless faces so only these carry UVs.
            steel_id=self.slots.index(alum)
            parts=[Part(self.name),Part(self.name+'  •  grain')]
            keys=[{},{}]
            for f,mi,smoothface in zip(self.f,self.mat,self.smooth):
                j=int(mi==steel_id);target=parts[j];lut=keys[j]
                for i in f:
                    if i not in lut:lut[i]=target.vtx(self.v[i],self.n.get(i))
                target.face([lut[i] for i in f],self.slots[mi],sm=smoothface)
            parts[1].finish()
            return parts[0].finish()
        me=bpy.data.meshes.new(self.name)
        me.from_pydata(self.v,[],self.f)
        for m in self.slots: me.materials.append(m)
        me.polygons.foreach_set('material_index',self.mat)
        me.polygons.foreach_set('use_smooth',self.smooth)
        if self.n:
            nn=[(0,0,0)]*len(self.v)
            for i,n in self.n.items():nn[i]=n
            me.normals_split_custom_set_from_vertices(nn)
        me.update()
        ob=bpy.data.objects.new(self.name,me);ext.objects.link(ob)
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
def bolt(P,o,n,r,hexmat=nickel,washer=steel):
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
def panel(P,M,xs,ys,m,rev=False,d=0,flip=False,sm=True):
    P.grid([[M(x,y,d) for x in xs] for y in ys],m,rev!=flip,sm=sm)
def mould(P,M,xs,profile,m,rev=False,caps=False):
    rings=[]
    for x in xs:
        rings.append([P.vtx(M(x,z,d)) for z,d in profile])
    for i in range(1,len(rings)):
        P.strip(rings[i-1],rings[i],m,not rev,True)
    # profile traverses from lower return to front to upper return
    if caps:
        P.face(rings[0],m,rev,False);P.face(rings[-1],m,not rev,False)
def lip(P,M,xs,z,h,d,m,rev=False,inner=-.002):
    r=h*.5
    profile=[(z-r,inner),(z-r+.0005,d*.55),(z-r*.775,d*.883),(z-r*.41,d),(z+r*.41,d),(z+r*.775,d*.883),(z+r-.0005,d*.55),(z+r,inner)]
    mould(P,M,xs,profile,m,rev,True)
def beads(P,M,coords,m,r=.0055,rev=False,offset=0,h=None,N=10):
    for u,z in coords:
        pip(P,M(u,z,offset),normal(M,u,z,rev),r,m,h,N)
def walk(P,M,u0,u1,z,d,r,m,step=.05,N=8):
    tube(P,[M(s,z,d) for s in spaced(u0,u1,step)],r,m,N)
def vertical(P,M,u,z0,z1,d,r,m,N=8):
    tube(P,[M(u,z,d) for z in spaced(z0,z1,.032)],r,m,N)
def belly(s):
    if s<-5.30:return .251+.233*smooth((-s-5.3)/(R-5.3))**1.18
    if s>6.23:return .251+.035*smooth((s-6.23)/(F-6.23))
    return .251
# A drawn hem arcs over each opening, then folds back behind the side sheet.
ARCH=.688
def archstations(a,b):
    start=a
    p=[]
    for xc in TRUCKS:
        if not (a<xc<b):continue
        p.extend((s,belly(s)) for s in stations(start,xc-1.384)[int(start!=a):-1])
        chain=[(1.384,.251),(1.307,.251),(1.294,.295),(1.27,.407),
               (1.226,.611),(1.134,ARCH),(.97,ARCH)]
        raw=curve(chain[:4],13)[:-1]+curve(chain[3:],22)
        p.extend((xc-q[0],q[1]) for q in raw)
        p.extend((s,ARCH) for s in seq(xc-.97,xc+.97,15)[1:-1])
        p.extend((xc+q[0],q[1]) for q in reversed(raw))
        start=xc+1.384
    p.extend((s,belly(s)) for s in stations(start,b)[int(start!=a):])
    return p
def skirt():
    for k,desc in ((1,'Port'),(-1,'Door side')):
        M=side(k);rev=k==1
        lower=Part(desc+'  |  Skirts, returned truck openings')
        body=Part(desc+'  |  Rolled coach sides')
        pinline=Part(desc+'  |  Double gold lining')
        for a,b in LOWERS[k]:
            xs=stations(a,b)
            chain=archstations(a,b)
            edge=[M(u,z,0) for u,z in chain]
            lower.grid([[M(u,mix(z,.829,t)) for u,z in chain] for t in seq(0,1,16)],ruby,rev)
            lower.grid([[M(u,z,off) for u,z in chain] for off in [0,-.022,-.088]],[rubyedge,lining],not rev)
            tube(lower,[M(u,z+.006,.0002) for u,z in chain],.0064,ruby,10)
            tube(lower,[M(u,z+.020,-.002) for u,z in chain],.0039,rubyedge,8)
            # Return behind the skirt. A dark cavity remains through the truck bay.
            lower.grid([[M(u,mix(z,.83,t),-.088) for u,z in chain] for t in seq(0,1,8)],lining,not rev)
            panel(body,M,xs,spaced(.829,BELT,.05),ruby,rev)
            panel(body,M,xs,spaced(BELT,SILL,.028),ivory,rev)
            lip(body,M,xs,BELT+.008,.016,.0073,ivory,rev)
            lip(body,M,xs,SILL,.020,.012,ivory,rev)
            for z in (1.016,1.535):
                if z<1.1 and a< -R+.005: aa=-R+1.256
                else:aa=a
                if z<1.1 and b>F-.005:bb=F-1.311
                else:bb=b
                if bb<=aa:continue
                panel(pinline,M,stations(aa,bb),[z-.0056,z+.0056],pin,rev,d=.00248)
            for u in (a,b):
                if abs(u+R)<.001 or abs(u-F)<.001:continue
                # Shut faces are visible beside the rubber edge of each leaf.
                body.grid([[M(u,z,d) for d in (-.088,0)] for z in spaced(belly(u),SILL,.028)],rubyedge,rev!=(u==b))
        lower.finish();body.finish();pinline.finish()
    # Thin underside below the future floor, with the chases for door steps.
    P=Part('Underframe  |  Sealed belly pans and channels')
    xs=sorted(set(stations(-R+.0001,F-.0001,.18,.03)+[v for pair in DOORS for v in pair]))
    def yz(s,k,z):
        return S(k,s,z,-.056)
    for a,b in zip(xs,xs[1:]):
        mid=(a+b)*.5
        doorway=any(u<mid<v for u,v in DOORS)
        pa,pb=yz(a,1,.827),yz(b,1,.827)
        qa,qb=yz(a,-1,.827),yz(b,-1,.827)
        if doorway:qa.y=qb.y=-.905
        for z,flip in [(.827,False),(.764,True)]:
            P.face([P.vtx((p.x,p.y,z)) for p in [qa,qb,pb,pa]],lining,flip,False)
        for j,(p,q) in enumerate(((qa,qb),(pb,pa))):
            P.face([P.vtx((x.x,x.y,z)) for x,z in [(p,.764),(q,.764),(q,.827),(p,.827)]],lining,False,False)
    # The lower pans turn in from the skirt and span to the centre, leaving
    # both truck positions completely open. Fan construction at either end
    # keeps the rolled corner tangent without a collapsed row of vertices.
    for k in (1,-1):
        for a,b in [(-JCT[-1],-4.854),(-2.08,2.08),(4.854,JCT[1])]:
            xx=sorted(set(stations(a,b,.137,.031)+[x for pair in DOORS for x in pair if a<x<b]))
            for lo,hi in zip(xx,xx[1:]):
                entry=k<0 and any(l<(lo+hi)*.5<r for l,r in DOORS)
                edge=[]
                for s in (lo,hi):
                    v=S(k,s,belly(s)+.014,-.079)
                    if entry:v.y=-.895
                    edge.append(v)
                P.grid([edge,[V((s,0,.346)) for s in (lo,hi)]],lining,k<0)
        for sign in (-1,1):
            cc=P.vtx((sign*JCT[sign],0,.346))
            xx=stations(-R,-JCT[-1],.087,.023) if sign<0 else stations(JCT[1],F,.087,.023)
            contour=[]
            for s in xx:
                pt=S(k,s,belly(s)+.014,-.079)
                if sign>0 and k<0 and s<=6.398:pt.y=-.895
                contour.append(P.vtx(pt))
            for a,b in zip(contour,contour[1:]):P.face((a,b,cc),lining,k<0)
    # Sub-sill pads on the body align with the circular truck sockets. Their
    # lower surfaces stop just above the mating surfaces at z=.662.
    for x in TRUCKS:
        block(P,(x,0,.720),X,Y,Z,2.684,2.206,.095,.133,lining,.006)
        block(P,(x,0,.696),X,Y,Z,.552,2.013,.059,.072,iron,.005)
        turned(P,(x,0,.66235),Z,[(.193,0),(.215,.002),(.226,.013),(.226,.031),(.238,.044)],iron,72)
        for j in (-1,1):
            block(P,(x+j*1.247,0,.688),X,Y,Z,.069,2.114,.041,.018,iron,.003)
            for v in (-.97,.97):
                bolt(P,V((x+1.247*j,v,.669)),-Z,.0178,iron,steel)
    # Shallow returns, tie angles and removable underside panels, integral to
    # the carbody. Keep details inside the skirt and clear of the door chases.
    for x,width in ((-5.667,1.306),(-1.562,.807),(-.418,1.274),(1.134,1.419),(5.686,1.320)):
        for j in (-1,1):
            block(P,(x,j*.424,.323),X,Y,Z,width,.764,.063,.031,lining,.006)
            block(P,(x,j*.424,.293),X,Y,Z,width-.077,.667,.019,.027,iron,.004)
            for off in (-.28,.28):
                for u in spaced(x-width*.5+.104,x+width*.5-.104,.369):
                    bolt(P,V((u,j*.424+off,.284)),-Z,.0124,iron,steel)
            for off in (-.175,0,.175):
                block(P,(x,j*.424+off,.282),X,Y,Z,width-.224,.031,.014,.012,lining,.004)
    for x0,x1 in [(-6.38,-4.881),(-2.023,2.023),(4.881,6.35)]:
        for j in (-1,1):
            block(P,((x0+x1)*.5,j*.839,.308),X,Y,Z,x1-x0,.067,.071,.014,iron,.005)
    for k in (1,-1):
        for a,b in [(-6.019,-4.895),(-2.04,2.04),(4.899,6.402)]:
            block(P,((a+b)/2,.821*k,.556),X,Z,-Y,b-a,.422,.083,.05,lining,.005)
        block(P,(0,.464*k,.734),X,Z,-Y,12.738,.047,.076,.018,iron,.004)
    for x in [-6.417,-4.885,-2.057,2.057,4.89,6.403]:
        block(P,(x,0,.609 if x<-6 else .525),Y,Z,X,1.931 if abs(x)>6 else 2.212,.27 if x<-6 else .431,.049,.027,lining,.003)
    P.finish()
info('Drawing coach sides')
skirt()

# Formed windows, no mask or opaque plane behind the glazing. The throat,
# gasket, bright edge and return are separate sections around the same hole.
def radical(t,r):
    return r-sqrt(max(0,r*r-(r-t)**2)) if t<r else 0
def fill(P,M,rect,r,d,m,rev=False,nx=6,nz=8):
    l,h,b,t=rect
    sw,se,ne,nw=([r]*4 if isinstance(r,(int,float)) else r)
    zz=set(seq(b,t,nz))
    for z,r0,direction in [(b,sw,1),(b,se,1),(t,ne,-1),(t,nw,-1)]:
        for k in range(1,10):
            zz.add(z+direction*r0*(1-cos(k*pi/18)))
    rows=[];prev=-1e3
    for z in sorted(zz):
        if z-prev<.000012:continue
        prev=z
        x1=l+max(radical(z-b,sw),radical(t-z,nw))
        x2=h-max(radical(z-b,se),radical(t-z,ne))
        rows.append([M(u,z,d) for u in seq(x1,x2,nx)])
    P.grid(rows,m,rev)
def cover(P,M,rect,r,d0,d1,m,rev=False,nx=10,nz=5,edge=.001):
    plaque(P,M,rect,r,d0,d1,m,edge,rev,6,(nx,nz),False)
    fill(P,M,inset(rect,edge),r-edge,d1,m,rev,nx,nz)
    fill(P,M,inset(rect,edge),r-edge,d0,m,not rev,nx,nz)
def aperture(P,G,M,out,rect,r,rev,style='side',nx=8,nz=12):
    # offsets and returns in metres from the laid-out outer glass boundary
    n=10
    def rim(q,ds):
        return [M(x,z,ds) for x,z in rr(*inset(rect,q),expand(r,-q),n,nx,nz)]
    if style in ('windscreen','backlight'):
        profile=[(-.018,0),(-.013,.002),(-.009,.005),(-.004,.004),(0,.0004),(.005,-.006),(.009,-.016),(.010,-.033),(.014,-.035),(.015,-.028),(.018,-.022),(.023,-.020),(.029,-.021),(.033,-.025),(.034,-.032),(.034,-.046),(.032,-.049),(.019,-.053),(.013,-.053),(.013,-.065),(.003,-.074),(-.010,-.074)]
        mats=[ivory]*7+[cream]+[rubber]*8+[black,rubber,cream,ivory,ivory]
        sheet=-.038
        q=.030;gm=glass;inner=-.074
    elif style=='standee':
        profile=[(-.009,0),(-.004,.002),(0,.0008),(.002,-.003),(.003,-.006),(.004,-.002),(.009,.0004),(.014,-.001),(.017,-.006),(.017,-.017),(.016,-.023),(.009,-.024),(.005,-.021),(.003,-.034),(-.006,-.041)]
        mats=[ivory,ivory,cream,cream,black,rubber,rubber,black,rubber,rubber,black,rubber,nickel,ivory]
        sheet=-.013;q=.014;gm=quarter;inner=-.041
    elif style=='leaf':
        profile=[(-.007,0),(-.003,.0016),(0,0),(.001,-.005),(.003,-.001),(.007,.0001),(.012,-.003),(.014,-.008),(.014,-.026),(.010,-.032),(.004,-.031),(.001,-.038),(-.008,-.04)]
        mats=[ivory,ivory,cream,rubber,black,rubber,black,rubber,black,rubber,cream,ivory]
        sheet=-.015;q=.012;gm=glass;inner=-.04
    else:
        profile=[(-.009,0),(-.003,.001),(0,-.0004),(.002,-.006),(.003,-.010),(.005,-.004),(.007,-.001),(.013,-.001),(.016,-.003),(.018,-.008),(.018,-.020),(.016,-.024),(.010,-.027),(.006,-.024),(.006,-.037),(.004,-.043),(-.004,-.049)]
        mats=[ivory,ivory,ivory,cream,rubber,rubber,black,rubber,rubber,rubber,black,nickel,rubber,cream,ivory,ivory]
        sheet=-.014;q=.015;gm=glass;inner=-.049
    rad=[min(max(a,.014),min(out[1]-out[0],out[3]-out[2])*.476) for a in expand(r,.007 if style=='standee' else .012)] if isinstance(r,(tuple,list)) else min(r+.008,min(out[1]-out[0],out[3]-out[2])*.474)
    # The land between the gasket and panel perimeter follows the actual
    # body curvature, even where a sash wraps around the end of the car.
    edge=rr(*out,rad,n,nx,nz,True)
    mouth=rr(*inset(rect,profile[0][0]),expand(r,-profile[0][0]),n,nx,nz)
    def land(a,b,d,mat,flip=False):
        rows=[]
        for t in seq(0,1,5 if nx>=16 else 2):
            rows.append([M(mix(x,u,t),mix(z,v,t),d) for (x,z),(u,v) in zip(a,b)])
        P.grid(rows,mat,rev!=flip,True)
    land(edge,mouth,0,ivory)
    P.grid([rim(q0,d0) for q0,d0 in profile],mats,rev,True)
    ret=rr(*inset(rect,profile[-1][0]),expand(r,-profile[-1][0]),n,nx,nz)
    land(edge,ret,inner,ivory,True)
    fill(G,M,inset(rect,q),expand(r,-q),sheet,gm,rev,nx,nz)
def window_detail(P,M,rect,rev,nx=8,quarterlight=False):
    l,r,b,t=rect
    # Stainless retaining channels, division bars, slider handles and latch.
    if not quarterlight:
        path_rr(P,M,inset(rect,.0186),.006,-.0094,.00265,nickel,8,nx,11)
        path_rr(P,M,inset(rect,.021),.004,-.0107,.00132,steel,6,nx,11)
    x=(l+r)*.5
    for z in ([1.982] if b<1.85 else []):
        xs=seq(l+.013,r-.013,nx)
        mould(P,M,xs,[(z-.011,-.014),(z-.011,-.006),(z-.008,-.003),(z+.007,-.003),(z+.010,-.006),(z+.010,-.014)],nickel,rev,True)
        tube(P,[M(u,z+.0068,-.0033) for u in xs],.0025,chrome,8)
        for u in (l+.030,r-.030):pip(P,M(u,z,-.003),normal(M,u,z,rev),.0043,steel,N=8)
    zs=spaced(b+.015,t-.016,.043)
    P.grid([[M(x+v,z,d) for v,d in [(-.008,-.013),(-.008,-.006),(-.006,-.004),(.005,-.004),(.008,-.006),(.008,-.013)]] for z in zs],nickel,rev)
    vertical(P,M,x-.0042,b+.015,t-.016,-.004,.0016,chrome,7)
    if not quarterlight:
        plaque(P,M,(x-.027,x+.027,t-.037,t-.021),.004,-.011,-.001,nickel,.001,rev)
        beads(P,M,[(x-.018,t-.029),(x+.018,t-.029)],steel,.003,rev,-.001)
        for z in [b+.036,t-.05]:
            for u in [l+.0195,r-.0195]:pip(P,M(u,z,-.007),normal(M,u,z,rev),.00275,chrome,N=8)
def sweep(P,M,xs,low,high,m,rev=False,n=9,d=.0):
    P.grid([[M(x,mix(low(x),high(x),t),d) for x in xs] for t in seq(0,1,n)],m,rev)
def const(x):return lambda _:x
def windows():
    for k,desc in [(1,'Port'),(-1,'Door side')]:
        M=side(k);rev=k>0
        P=Part(desc+'  |  Pier panels and glazing rebates')
        G=Part(desc+'  |  Clear drop lights')
        D=Part(desc+'  |  Sash rails and brightwork')
        ST=Part(desc+'  |  Standee lights and moulded seals')
        SG=Part(desc+'  |  Bronze ventilating glass')
        RIB=Part(desc+'  |  Clerestory band and drip mouldings')
        for a,b,count in BAYS[k]:
            xx=seq(a,b,count)
            for i,(l,h) in enumerate(zip(xx,xx[1:])):
                outer=(l,h,SILL,LINTEL)
                inner=(l+.047,h-.047,SILL+.019,LINTEL-.020)
                aperture(P,G,M,outer,inner,.023,rev,nx=9 if l>-5.65 else 20)
                window_detail(D,M,inner,rev,10 if l>-5.65 else 22)
                top=(l+.087,h-.087,CLBASE+.018,REVEAL-.027)
                aperture(ST,SG,M,(l,h,CLBASE,REVEAL),top,.106,rev,'standee',nx=9,nz=3)
                path_rr(ST,M,inset(top,.016),.09,-.0095,.0025,steel,7,9,2)
                # tiny polished catches at the lower edge of the quarter panes
                cx=(l+h)/2
                plaque(ST,M,(cx-.020,cx+.020,top[2]+.004,top[2]+.017),.003,-.004,.002,nickel,.0008,rev)
                if i or l==WINREAR:
                    vertical(D,M,l,SILL+.014,LINTEL-.007,-.0012,.0019,palejoint)
                    beads(D,M,[(l+.011,z) for z in [1.774,1.859,1.947,2.179,2.329,2.408,2.512,2.782]],ivory,.0053,rev)
            xs=stations(a,b)
            panel(RIB,M,xs,seq(LINTEL,CLBASE,4),ivory,rev)
            lip(RIB,M,xs,CLBASE-.006,.021,.013,ivory,rev)
        if k==1:
            rect=(LEFTF+.043,PILOT-.038,SILL+.018,LINTEL-.020)
            aperture(P,G,M,(LEFTF,PILOT,SILL,LINTEL),rect,.029,rev,nx=14)
            window_detail(D,M,rect,rev,14)
            rect=(PILOT+.041,FA-.053,SILL+.018,LINTEL-.021)
            aperture(P,G,M,(PILOT,FA,SILL,LINTEL),rect,(.073,.082,.183,.051),rev,nx=32,nz=16)
            window_detail(D,M,rect,rev,30,True)
            beads(D,M,[(PILOT,z) for z in spaced(1.774,2.412,.091)],ivory,.0052,rev)
            front_end=LEFTF
        else:
            panel(P,M,stations(DOORS[1][1],FA),spaced(SILL,LINTEL,.024),ivory,rev)
            for l,h in DOORS:
                if l<0:panel(RIB,M,stations(l,h),spaced(LINTEL,REVEAL,.033),ivory,rev)
                lip(RIB,M,stations(l-.030,h+.03),LINTEL+.001,.033,.022,ivory,rev)
            front_end=DOORS[1][0]
        # Rear quarter, large asymmetric radii above the last window.
        rect=(RA+.065,WINREAR-.068,SILL+.020,LINTEL-.021)
        aperture(P,G,M,(RA,WINREAR,SILL,LINTEL),rect,(.079,.065,.071,.298),rev,nx=35,nz=20)
        window_detail(D,M,rect,rev,32,True)
        # Cream above the front quarter, with a curved border to the red brow.
        def brow(s):return CLBASE+(2.694-CLBASE)*smooth((s-5.27)/(FA-5.27))
        xs=stations(front_end,FA,.027,.012)
        def join(s):
            return brow(s) if k>0 else mix(REVEAL,2.694,smooth((s-front_end-.119)/(FA-front_end-.119))**1.355)
        sweep(RIB,M,xs,const(LINTEL),join,ivory,rev,15)
        sweep(RIB,M,xs,join,const(COVE),ruby,rev,16)
        if k>0:
            tube(RIB,[M(u,brow(u),.003) for u in xs],.0109,ivory,12)
        else:
            # The drip rail stops at the jamb. Above the door, the paint
            # line stays almost straight, then dives gently into the brow.
            lip(RIB,M,stations(front_end,front_end+.077),CLBASE-.006,.021,.013,ivory,rev)
            tube(RIB,[M(u,join(u),.003) for u in xs if u>=DOORS[1][1]-.043],.0109,ivory,12)
        # The small upper lights sit in an elongated cream cartouche. Both
        # ends curl back through a painted half-round into the coving.
        if k>0:
            xc=LEFTF
            arc=[(xc+.141*cos(t),2.67+.141*sin(t)) for t in seq(-pi/2,pi/2,32)]
            RIB.grid([[M(xc+.141*cos(t)*q,2.67+.141*sin(t),.003) for q in seq(0,1,8)] for t in seq(-pi*.49996,pi*.49996,32)],ivory,rev)
            tube(RIB,[M(u,z,.0036) for u,z in arc],.0034,cream,9)
        else:
            tube(RIB,[M(u,join(u)+.004,.0018) for u in xs if u<=DOORS[1][1]-.027],.0044,rubyedge,10)
            beads(RIB,M,[(u,join(u)+.015) for u in spaced(front_end+.040,DOORS[1][1]-.05,.16)],ruby,.0045,rev)
        # Red coving over the long side.
        xs=stations(WINREAR,front_end,.118,.015)
        panel(RIB,M,xs,seq(REVEAL,COVE,10),ruby,rev)
        lip(RIB,M,stations(WINREAR,LEFTF if k>0 else 5.075),REVEAL+.004,.008,.0045,rubyedge,rev)
        # Cascading stripe at the tail, tangent at the rear quarter light.
        xs=stations(RA,WINREAR,.014,.012)
        panel(RIB,M,xs,spaced(LINTEL,COVE,.023),ivory,rev)
        panel(RIB,M,stations(-R,RA),spaced(2.842,COVE,.014),ivory,rev)
        # Hand-drawn return rises almost vertically, tucked behind the pillar.
        def aftReturn(t,high):
            if high:
                return V((bern(RA+.014,RA+.020,RA+.034,WINREAR,t),bern(1.754,2.568,COVE,COVE,t)))
            return V((bern(RA+.020,RA+.111,RA+.237,WINREAR,t),bern(1.754,2.361,CLBASE,CLBASE,t)))
        # Shape the stripe as an arch above the glass and taper it at the sill.
        lows=[];highs=[]
        for t in seq(0,1,67):
            low=aftReturn(t,False);high=aftReturn(t,True)
            lows.append(low);highs.append(high)
        RIB.grid([[M(*low.lerp(high,q),.00082+.00188*smooth((WINREAR-high.x)/.052)) for low,high in zip(lows,highs)] for q in seq(0,1,16)],ruby,rev)
        tube(RIB,[M(u,z,.004) for u,z in lows],.0084,ivory,10)
        arc=[(WINREAR-.141*cos(t),2.67+.141*sin(t)) for t in seq(-pi/2,pi/2,32)]
        RIB.grid([[M(WINREAR-.141*cos(t)*q,2.67+.141*sin(t),.0045) for q in seq(0,1,8)] for t in seq(-pi*.49996,pi*.49996,32)],ivory,not rev)
        tube(RIB,[M(u,z,.0048) for u,z in arc],.0033,cream,9)
        # The return and belt meet under the narrow vertical lap.
        vertical(RIB,M,WINREAR,REVEAL+.002,COVE-.001,.0008,.00245,rubyedge,9)
        beads(RIB,M,[(WINREAR+.013,z) for z in (2.833,2.924)],ruby,.0055,rev)
        beads(RIB,M,[(WINREAR-.120*cos(t),2.67+.120*sin(t)) for t in (-1.212,-.689,0,.689,1.212)],ivory,.0046,rev,.0045)
        for Q in (P,G,D,ST,SG,RIB):Q.finish()
    # The windshields rake back through a common waist line. Each is a
    # separate curved field, held by the pressed frame and a black gasket.
    for e,desc,limit,top in [(1,'Front',FQ,2.694),(-1,'Rear',RQ,2.842)]:
        M=endface(e)
        P=Part(desc+'  |  Pressed screen surround')
        G=Part(desc+'  |  Paired curved screens')
        for j in (-1,1):
            rc=(0,limit,SILL,top) if j==1 else (-limit,0,SILL,top)
            inner=(rc[0]+(.020 if j==1 else .06),rc[1]-(.020 if j==-1 else .06),SILL+.032,top-(.07 if e<0 else .070))
            if e==1:rad=(.102,.160,.199,.101)
            else:rad=(.078,.169,.442,.085)
            if j<0:rad=rad[1],rad[0],rad[3],rad[2]
            aperture(P,G,M,rc,inner,rad,False,'windscreen' if e>0 else 'backlight',nx=37,nz=26)
            path_rr(P,M,inset(inner,.024),expand(rad,-.024),-.020,.00255,black,10,42,20)
            beads(P,M,[(j*(limit-.026),z) for z in spaced(1.788,top-.054,.098)],ivory,.0058)
        beads(P,M,[(0,z) for z in spaced(1.691,top-.019,.093)],ivory,.0057)
        beads(P,M,[(u,top-.032) for u in spaced(-limit+.080,limit-.080,.128) if abs(u)>.021],ivory,.0055)
        xx=seq(-limit,limit,136)
        if e==1:
            panel(P,M,xx,seq(top,COVE,18),ruby)
            lip(P,M,xx,top-.002,.022,.014,ivory)
        else:
            # rear glazing has a bright brow which turns down with the upper corners
            for j in (-1,1):
                points=[M(j*u,2.801,-.0005) for u in seq(0,.686,32)]
                points.extend(M(j*(.686+.444*sin(t)),2.359+.442*cos(t),-.0001) for t in seq(0,pi*.5,42)[1:])
                points.extend(M(j*1.130,z,-.0001) for z in seq(2.359,1.770,24)[1:])
                tube(P,points,.0082,ivory,12)
        P.finish();G.finish()
info('Piercing sashes and end screens')
windows()

def doors():
    M=side(-1)
    for index,(a,b) in enumerate(DOORS):
        prefix=('Center' if index==0 else 'Front')+' doors'
        D=Part(prefix+'  |  Recess, threshold and header')
        G=Part(prefix+'  |  Eight narrow panes')
        H=Part(prefix+'  |  Steel foot plates and knuckles')
        def E(x,z,d=0):
            return M(x,z,d-.013)
        for l,h in ((a-.027,a+.014),(b-.014,b+.027)):
            cover(D,M,(l,h,.262,LINTEL),.009,-.057,.007,rubber,nx=3,nz=22)
            cover(D,M,(l+.006,h-.013,.318,LINTEL-.021),.006,-.004,.009,cream if l<a else rubyedge,nx=2,nz=22)
            beads(D,M,[((l+h)/2,z) for z in spaced(.364,2.39,.126)],nickel,.0053,False,.009)
        cover(D,M,(a+.005,b-.005,.252,.353),.012,-.071,.006,groove,nx=28)
        cover(D,M,(a+.016,b-.016,.267,.326),.009,-.003,.018,alum,nx=28)
        lip(D,M,stations(a+.016,b-.016),.322,.009,.019,nickel)
        cover(D,M,(a-.019,b+.019,LINTEL-.041,LINTEL+.009),.009,-.066,.001,groove,nx=22)
        lip(D,M,stations(a-.037,b+.037),LINTEL+.008,.028,.027,ivory)
        for x in spaced(a+.046,b-.046,.136):
            pip(H,M(x,.294,.0182),normal(M,x,.294),.0062,nickel)
            pip(H,M(x,LINTEL+.008,.0268),normal(M,x,LINTEL),.0057,ivory)
        # A folded return under the step, no cabin flooring.
        D.grid([[M(u,z,d) for u in stations(a,b,.078)] for z,d in [(.264,-.009),(.265,-.33),(.814,-.33),(.814,-.065)]],lining,True)
        xx=seq(a+.012,b-.012,4)
        for j,(l,h) in enumerate(zip(xx,xx[1:])):
            doc=Part(prefix+f'  |  Folding leaf {j+1}')
            l+=.008;h-=.008
            margin=(h-l)*.209
            for bot,top,lo,hi in ((.348,1.458,.622,1.393),(1.458,2.410,1.526,2.293)):
                rect=(l+margin,h-margin,lo,hi)
                aperture(doc,G,E,(l,h,bot,top),rect,.044,False,'leaf',nx=5,nz=11)
                path_rr(doc,E,inset(rect,.0105),.034,-.0006,.0014,steel,7,6,13)
            for u in (l,h):
                doc.grid([[E(u,z,d) for d in [-.04,.0001]] for z in spaced(.348,2.410,.036)],cream,u==h)
                beads(doc,E,[(u+(.015 if u==l else -.015),z) for z in (.532,1.387,1.439,1.478,1.531,2.302,2.379)],nickel,.0039)
            for z in (.348,2.410):
                doc.grid([[E(u,z,d) for u in seq(l,h,7)] for d in (-.041,0)],cream,z>1)
            cover(H,E,(l+.009,h-.009,.351,.463),.008,-.003,.006,alum,nx=6,nz=2)
            for u in (l+.025,h-.025):
                for z in (.365,.447):
                    pip(H,E(u,z,.0063),normal(E,u,z),.0065,nickel,N=12)
                    rod(H,E(u-.0036,z,.0097),E(u+.0036,z,.0097),.00059,steel,6)
            doc.finish()
        for j,x in enumerate(xx):
            w=.014 if j in (0,2,4) else .009
            cover(D,E,(x-w,x+w,.337,2.416),w*.62,-.049,-.001 if j==2 else .001,rubber,nx=2,nz=28)
            if j in (1,3):
                vertical(H,E,x,.366,2.406,.0065,.0062,steel,10)
            for z in ([.461,1.467,2.368] if j!=2 else [.395,2.364]):
                if j in (1,3):
                    for u in (-.021,.021):
                        cover(H,E,(x+u-.016,x+u+.016,z-.048,z+.048),.0075,-.003,.0038,nickel,nx=2,nz=3)
                        for dz in (-.029,.029):pip(H,E(x+u,z+dz,.0038),normal(E,x+u,z+dz),.0047,steel)
                    for dz in [-.031,0,.031]:
                        rod(H,E(x,z+dz-.0147,.010),E(x,z+dz+.0147,.010),.0105,nickel,16,.0018)
                else:
                    rod(H,E(x,z-.021,.007),E(x,z+.021,.007),.0101,iron,14,.0016)
        D.finish();G.finish();H.finish()
info('Fitting the folding doors')
doors()

# Compound roof. A transverse crown falls into both end caps with common
# first derivatives at the eaves, the cap tangencies and the longitudinal seam.
def roof(k,s,t,d=0):
    p=V((*base(s,k,crownDims(t)),crownZ(t)))
    if d:p+=roof_normal(k,s,t)*d
    return p
def roof_normal(k,s,t):
    u=clamp(s,-R+.00105,F-.00105);v=min(t,.998)
    dx=roof(k,u+.001,v)-roof(k,u-.001,v)
    dt=roof(k,u,v+.0005)-roof(k,u,v-.0005)
    return -k*dx.cross(dt).normalized()
def roof_at(x,y,d=0):
    # Inverse of the barrel (used for cast pedestals and foot flanges).
    a,b=0.,1.
    e=sgn(x);xx=max(0,abs(x)-JCT[e])
    for _ in range(23):
        t=(a+b)*.5
        w,f,r=crownDims(t)
        l=(f if e>0 else r)-JCT[e]
        if (abs(y)/max(w,.00001))**3.08+(xx/max(l,.000001))**3.08>1:b=t
        else:a=t
    return V((x,y,crownZ((a+b)/2)+d))
def roof_rivet(P,o,n,r,h):
    # A shallow annular seat takes a thin line of shadow between the two
    # coats of paint. The crown stays in the same warm enamel as the skin.
    turned(P,o,n,[(r*1.13,-.0011),(r*1.16,h*.101),(r*1.06,h*.227),(r*.89,h*.295),
                  (r*.794,h*.706),(r*.501,h*.952),(0,h)],[palejoint,palejoint,palejoint,cream,cream,ivory],12,cap=False)
def roofdeck():
    P=Part('Canopy  |  Crown and compound end caps')
    A=Part('Canopy  |  Eave piping and crown seams')
    B=Part('Canopy  |  Rivet runs and screw heads')
    for k in (-1,1):
        ss=stations(-R,F,.172,.017)
        old=None
        for t in seq(0,1,54):
            row=[]
            for s in ss:
                if t==1 and row and (s<=-JCT[-1] or s>JCT[1]):
                    row.append(row[-1]);continue
                row.append(P.vtx(roof(k,s,t),Z if t==1 else roof_normal(k,s,t)))
            if old:P.strip(old,row,ivory,k>0)
            old=row
        # thin weatherstrip at the lower hem of the roof
        start=-5.885
        tube(A,[S(k,s,COVE,.0012) for s in stations(start,F,.085,.013)],.003,ivory,9)
        # Riveted transverse strips, staggered to either side of the seam.
        for s in [-6.636,-5.55,-4.01,-2.237,.092,2.386,4.741,5.968,6.556]:
            tube(A,[roof(k,s,t,-.00031) for t in seq(0,1,65)],.00218,palejoint,7)
            tube(A,[roof(k,s+.0075,t,-.00078) for t in seq(0,1,65)],.0021,ivory,7)
            last=None
            for t in seq(.026,.996,350):
                point=roof(k,s+.016,t)
                if abs(point.y)<.041 or (last is not None and (last-point).length<.079):continue
                roof_rivet(B,point,roof_normal(k,s+.016,t),.0078,.0037)
                last=point
            if s>WINREAR:
                vertical(A,side(k),s,REVEAL+.013,COVE-.006,-.00051,.00138,panelseam,7)
                beads(B,side(k),[(s+.013,z) for z in [2.837,2.926]],ruby,.0053,k>0)
        for t in (.33,):
            tube(A,[roof(k,s,t,-.00035) for s in stations(-R,F,.147,.014)],.00208,palejoint,7)
            tube(A,[roof(k,s,t-.007,-.00072) for s in stations(-R,F,.147,.014)],.00215,ivory,7)
            for s in spaced(-R+.05,F-.05,.117):
                roof_rivet(B,roof(k,s,t+.010),roof_normal(k,s,t+.010),.00735,.0031)
    # Fore/aft seams creep over both domes into the narrow cap.
    for e in (1,-1):
        ss=e*STOP[e]
        tube(A,[roof(1,ss,t,-.00112) for t in seq(.0,1,56)],.00165,palejoint,7)
        for t in seq(.05,.88,13):
            roof_rivet(B,roof(1,ss,t),roof_normal(1,ss,t),.0063,.00245)
    rod(A,(-JCT[-1],0,PEAK-.00155),(JCT[1],0,PEAK-.00155),.0022,palejoint,8)
    for s in spaced(-JCT[-1]+.05,JCT[1]-.05,.113):
        roof_rivet(B,(s,.011,PEAK-.00012),Z,.00735,.00258)
    P.finish();A.finish();B.finish()
info('Lofting the crown')
roofdeck()

# The running rails are pressings, with a rolled bead between each brushed
# face. The end bumpers have a fourth flute and much deeper corner shoes.
def rail(A,B,M,xs,z0,z1,n,rev,fasteners,offset=0,edged=True):
    pitch=(z1-z0)/n
    levels=seq(z0,z1,n)
    def off(v):return v+offset
    # actual profile, including the undercut at the lower edge of each flange
    for i,(z,t) in enumerate(zip(levels,levels[1:])):
        center=(z+t)*.5
        profile=[(z,-.0009),(z,.0226),(z+.004,.0278),(z+.009,.0297),(z+.012,.0286),(z+.016,.0265),
                 (center-.009,.0253),(center,.0252),(center+.009,.02535),
                 (t-.016,.0265),(t-.012,.0286),(t-.009,.0297),(t-.004,.0278),(t,.0226),(t,-.0009)]
        mould(A,M,xs,[(v,off(x)) for v,x in profile],alum,rev,True)
    for j,z in enumerate(levels):
        profile=[(-.010,.017),(-.010,.031),(-.009,.039),(-.0077,.0433),(-.0054,.0456),(-.0029,.0466),(0,.047),(.0032,.0465),(.0054,.0457),(.0079,.0431),(.0094,.0401),(.010,.034),(.010,.018)]
        mould(A,M,xs,[(z+dz,off(d)) for dz,d in profile],nickel,rev,True)
        tube(A,[M(u,z+.00565,off(.04525)) for u in xs],.00115,chrome,7)
    if edged:
        for sign,u in ((1,xs[0]),(-1,xs[-1])):
            vertical(B,M,u+sign*.0018,z0-.006,z1+.006,off(.031),.0059,steel,10)
            vertical(B,M,u+sign*.0038,z0-.003,z1+.003,off(.037),.0038,nickel,10)
    for u in fasteners:
        for j in range(n):
            z=z0+(j+.5)*pitch
            o=M(u,z,off(.02532));nrm=normal(M,u,z,rev)
            r=.0138 if n==4 else .0122
            # shallow upset button in a burnished washer
            turned(B,o,nrm,[(r*1.14,-.0018),(r*1.18,.0003),(r*1.11,.00167),(r*.91,.0023)],steel,14)
            pip(B,o+nrm*.0021,nrm,r,nickel,.0073,14)
def fluting():
    A=Part('Rails  |  Side stainless pressings')
    B=Part('Rails  |  Coach bolts and escutcheons')
    FJOIN=F-1.354;RJOIN=-R+1.322
    for k in (-1,1):
        M=side(k)
        for a,b in LOWERS[k]:
            lo=max(a+.018,RJOIN);hi=min(b-.018,FJOIN)
            if hi-lo<.018:continue
            xs=stations(lo,hi,.119,.012)
            fx=[lo+.042,hi-.042] if hi-lo<.4 else spaced(lo+.049,hi-.049,.852)
            rail(A,B,M,xs,.728,.967,3,k>0,fx)
            # narrow gasket hidden by the steel except at the seam
            mould(A,M,xs,[(.714,-.002),(.714,.017),(.718,.021),(.973,.021),(.981,.017),(.981,-.002)],rubber,k>0,True)
    for e,end,limit,z0,z1 in [(1,'Pilot',1.351,.335,.764),(-1,'Tail',1.319,.499,.813)]:
        M=endface(e)
        P=Part(end+'  |  Deep fluted bumper, curved shoes')
        xs=seq(-limit,limit,178)
        spacing=[0]+[j*v for j in (-1,1) for v in (.367,.749,1.118,limit-.029)]
        rail(P,B,M,xs,z0,z1,4,False,spacing,.0178)
        mould(P,M,xs,[(z0-.014,-.003),(z0-.014,.029),(z0+.002,.039),(z1-.002,.039),(z1+.014,.029),(z1+.014,-.003)],steel,False,True)
        for j in (-1,1):
            u=j*.712
            # lower gusset straps sit between the rolled ribs
            for i in range(3):
                za,zb=seq(z0,z1,4)[i:i+2]
                cover(P,M,(u-.016,u+.016,za+.006,zb-.006),.005,.042,.055,nickel,nx=3,nz=4)
                for z in (za+.018,zb-.018):pip(B,M(u,z,.055),normal(M,u,z),.0058,steel)
            u=j*(limit-.012)
            cover(P,M,(u-.012,u+.012,z0-.002,z1+.002),.008,.002,.058,nickel,nx=2,nz=14,edge=.002)
            # thin vertical return just behind the open end of the top rib
            if e>0:
                u=j*(limit-.009)
                cover(P,M,(u-.014,u+.014,.755,.962),.008,.001,.021,rubyedge,nx=2,nz=5,edge=.003)
        P.finish()
    A.finish();B.finish()
def hatch(P,M,center,w,h,rev,mat=ruby,smat=panelseam,d=.00015):
    x,z=center;l=x-w/2;r=x+w/2;a=z-h/2;b=z+h/2
    rect=(l,r,a,b)
    cover(P,M,rect,.014,d-.001,d+.0019,mat,rev,6,6,.0008)
    path_rr(P,M,rect,.014,d+.0015,.00195,smat,7,8,9)
    beads(P,M,[(u,v) for u in [l+.016,r-.016] for v in spaced(a+.014,b-.014,.112)],mat,.0058,rev,d+.002)
    beads(P,M,[(u,v) for v in [a+.015,b-.015] for u in spaced(l+.012,r-.012,.142)[1:-1]],mat,.0055,rev,d+.002)
def panelling():
    A=Part('Skins  |  Riveted seams and skirt hatches')
    B=Part('Skins  |  Belt, sill and pillar hardware')
    for k in (-1,1):
        M=side(k);rev=k>0
        pts=[RA,-6.142,WINREAR,FA]
        for l,r,n in BAYS[k]:pts.extend(seq(l,r,n))
        if k>0:pts.extend([PILOT,6.401])
        else:pts.extend([DOORS[1][1]+.061])
        for u in sorted(set(pts)):
            if k<0 and any(l-.022<u<h+.022 for l,h in DOORS):continue
            inbay=any(abs(u-t)<1.37 for t in TRUCKS)
            if not inbay:
                zz=belly(u)+.027
                vertical(A,M,u-.009,zz-.01,.718,-.001,.00176,panelseam,7)
                beads(A,M,[(u,z) for z in spaced(zz,.689,.081)],ruby,.0059,rev,N=9)
            vertical(A,M,u-.009,.979,BELT,-.00087,.00155,panelseam,7)
            beads(A,M,[(u,z) for z in [1.001,1.059,1.135,1.212,1.289,1.365,1.442,1.514,1.576]],ruby,.00615,rev,N=10)
            if k<0:
                beads(A,M,[(u-.021,z) for z in [1.059,1.135,1.212,1.289,1.365,1.442,1.514]],ruby,.0045,rev,N=9)
            vertical(A,M,u-.009,1.612,1.737,-.001,.00165,palejoint,7)
            beads(B,M,[(u,z) for z in [1.623,1.721]],ivory,.0059,rev)
        for a,b in LOWERS[k]:
            beads(B,M,[(u,z) for u in spaced(a+.062,b-.048,.193) for z in [1.615,1.729]],ivory,.0045,rev)
            beads(A,M,[(u,belly(u)+.027) for u in spaced(a+.063,b-.062,.118) if all(abs(u-t)>1.39 for t in TRUCKS)],ruby,.00485,rev,N=8)
        for xc in TRUCKS:
            for j in (-1,1):
                beads(A,M,[(xc+j*x,z) for x,z in [(1.32,.405),(1.296,.491),(1.258,.574),(1.2,.637),(1.126,.685)]],ruby,.0065,rev,N=10)
        if k>0:
            hatch(A,M,(-1.923,1.198),.388,.304,rev)
            hatch(A,M,(-.181,.473),.816,.351,rev)
            hatch(A,M,(6.33,1.29),.211,.302,rev)
        else:
            hatch(A,M,(4.747,1.179),.146,.183,rev)
            hatch(A,M,(-5.992,1.318),.196,.265,rev)
            hatch(A,M,(6.566,.894),.199,.215,rev)
    for e in (1,-1):
        M=endface(e)
        for u in [0,-1.164,1.164]:
            vertical(A,M,u,.780 if e==1 else .971,BELT,-.00086,.00169,panelseam)
            beads(A,M,[(u,z) for z in spaced(.795 if e==1 else .971,1.573,.06) if abs(u)>.01 or e==1],ruby,.0052)
            beads(B,M,[(u,z) for z in spaced(1.621,1.724,.049)],ivory,.0059)
        for u in [-.959,.959]:
            for z in spaced(2.739,2.918,.075):
                pip(B,M(u,z,.0006),normal(M,u,z),.0056,ruby if e>0 else ivory)
        beads(A,M,[(u,.795 if e==1 else .979) for u in spaced(-1.20,1.20,.205)],ruby,.0053)
    A.finish();B.finish()
info('Rolling stainless rub rails')
fluting()
panelling()

# Lettering developed directly as outlines. The swelled serifs, ball terminal
# and narrow counters distinguish the gilded numbers from the rollsign alphabet.
from mathutils.geometry import tessellate_polygon
def draw(*seqs):
    out=[]
    for item in seqs:
        if len(item)==2:out.append(V(item))
        else:
            a,b,c,d,e,f=item
            out.extend(curve([out[-1],(a,b),(c,d),(e,f)],10)[1:])
    if (out[0]-out[-1]).length<.0001:out.pop()
    return out
def area2(c):return sum(p.x*q.y-q.x*p.y for p,q in zip(c,c[1:]+c[:1]))
def glyph(P,M,paths,d0,d1,m):
    paths=[[V(p) for p in c] for c in paths]
    for i,c in enumerate(paths):
        if (area2(c)<0)==(i==0):c.reverse()
    pts=[pt for path in paths for pt in path]
    tris=tessellate_polygon(paths)
    top=[P.vtx(M(*q,d1)) for q in pts];bot=[P.vtx(M(*q,d0)) for q in pts]
    for a,b,c in tris:
        flip=area2([pts[a],pts[b],pts[c]])<0
        P.face([top[a],top[b],top[c]],m,flip,False)
        P.face([bot[a],bot[b],bot[c]],m,not flip,False)
    i=0
    for path in paths:
        j=i+len(path);P.strip(bot[i:j],top[i:j],m,loop=True,sm=False);i=j
one=draw((0,0),(36,0),(36,3.3),(29.2,3.4,25.5,4.1,25.5,10),(25.5,68),(21.6,68),(16,62,8.5,59.1,0,57.3),(0,53.9),(7.0,55.4),(10.3,56,10.8,54,10.8,50.1),(10.8,10),(10.8,3.1,8,3.3,0,3.3))
zero=draw((27,-1.6),(8.7,-1.6,0,15.7,0,33.6),(0,51.9,9.9,68.3,27,68.3),(45.3,68.3,54,51.4,54,33.6),(54,15.5,45.3,-1.6,27,-1.6))
counter=draw((27,2.3),(36.8,2.3,38.4,15.9,38.4,33.5),(38.4,51.7,36.6,64.5,27,64.5),(17.3,64.5,15.9,51.8,15.9,33.5),(15.9,15.3,17.5,2.3,27,2.3))
five=draw((6.4,67.5),(16.7,65.9,34.2,63.7,46.9,68.6),(47.8,67.5),(45.5,52.8,30.8,50.9,10,54.6),(8.3,37.8),(13.8,42.6,20.1,44,27.3,44),(42.9,44,51.9,34.7,51.9,21.7),(51.9,7.1,41.2,-2.2,24.4,-2.2),(11.6,-2.2,.7,3.1,.7,13.7),(.7,26.3,17.1,25.6,17.1,14.2),(17.1,9.9,14.3,7.6,11.1,7.2),(12,4.8,17.1,2.4,22.3,2.4),(32.7,2.4,35.5,10.2,35.5,22.1),(35.5,32.4,31.8,38.7,22.1,38.7),(16.3,38.7,11.2,36.1,6.9,31.8),(3.2,33.4))
def fleet(P,M,width,height,Zmid):
    for ox,paths in ((0,[one]),(44.7,[zero,counter]),(110,[five]),(173,[one])):
        for dx,dy,d0,d1,mat in [(1.05,-1.1,.00045,.0014,shade),(0,0,.0016,.0037,gold)]:
            glyph(P,M,[[((p.x+ox-104.5+dx)*width/209,(p.y-33.5+dy)*height/69+Zmid) for p in path] for path in paths],d0,d1,mat)
def numbers():
    P=Part('Gilding  |  1051, nose and two sides')
    fleet(P,endface(1),.554,.181,.924)
    for k,u in [(-1,2.45),(1,-.10)]:
        def place(x,z,d):return S(k,u-k*x,z,d)
        fleet(P,place,.595,.211,1.285)
    P.finish()
# Block-printed silk, with a cut-out counter in A, R and the hand-cut ampersand.
alphabet={
'F':[[ (0,0),(0,58),(20.4,58),(20.4,50.1),(7.7,50.1),(7.7,33.6),(17.9,33.6),(17.9,25.6),(7.7,25.6),(7.7,0)]],
'M':[[ (0,0),(0,58),(9.9,58),(16.8,26.7),(17.1,26.7),(23.7,58),(33.5,58),(33.5,0),(26.0,0),(26,38.9),(25.8,38.9),(18,4.5),(15.1,4.5),(7.6,38.9),(7.3,38.9),(7.3,0)]],
'A':[[ (0,0),(9.3,58),(18.9,58),(28.6,0),(20.5,0),(18.8,12.1),(9.7,12.1),(7.9,0)],[(10.65,19.1),(17.7,19.1),(14.1,43.9)]],
'R':[draw((0,0),(0,58),(11.5,58),(20.4,58,23,52.7,23,43.6),(23,38.6),(23,32.6,21.2,29.0,17.8,26.9),(24.9,0),(16.8,0),(10.9,24.7),(7.6,24.7),(7.6,0)),
     draw((7.6,32.2),(10.7,32.2),(14.5,32.2,15.6,34.6,15.6,39.2),(15.6,43.9),(15.6,48.6,14.8,50.5,10.7,50.5),(7.6,50.5))],
'K':[[ (0,0),(0,58),(7.7,58),(7.7,34.8),(17.3,58),(25.4,58),(15,34.6),(26.1,0),(18,0),(10.6,24.1),(7.7,17.5),(7.7,0)]],
'E':[[ (0,0),(0,58),(20.3,58),(20.3,50.3),(7.8,50.3),(7.8,33.7),(17.5,33.7),(17.5,26.1),(7.8,26.1),(7.8,7.7),(20.4,7.7),(20.4,0)]],
'T':[[ (0,58),(23.2,58),(23.2,50.2),(15.5,50.2),(15.5,0),(7.7,0),(7.7,50.2),(0,50.2)]],
'&':[draw((28,0),(21.1,0),(19.1,4.1),(16.6,1.1,14.1,-.7,10.2,-.7),(3.5,-.7,.2,5.2,.2,12.5),(.2,18.8,2.2,23,6.9,27.8),(4,33.1,3,35.9,3,39.6),(3,45,6,49,11.1,49),(16.5,49,19.3,45.5,19.3,39.5),(19.3,33.6,16,29.7,13.3,26.9),(19.3,15.6),(20.4,18.7,20.7,21.1,20.8,23.9),(26,23.9),(25.7,18.3,24.6,13.5,22.7,9.3)),
     draw((9.8,22.2),(7.1,19.8,6.1,16,6.1,12.6),(6.1,8.6,7.3,5.3,11,5.3),(13.6,5.3,15,6.9,16.3,9.1)),
     draw((10.7,31.8),(12.4,33.6,14.1,36.5,14.1,39.8),(14.1,42.5,13.1,44.2,11.2,44.2),(9.3,44.2,8.6,42.3,8.6,39.9),(8.6,36.9,9.2,34.6,10.7,31.8))],
'W':[[ (0,58),(7.4,58),(11.8,23.4),(16.5,58),(23.1,58),(28,23.4),(32.2,58),(39.6,58),(32.2,0),(25.1,0),(19.8,34.7),(14.5,0),(7.4,0)]],
'H':[[ (0,0),(0,58),(7.7,58),(7.7,33.7),(15.7,33.7),(15.7,58),(23.4,58),(23.4,0),(15.7,0),(15.7,25.7),(7.7,25.7),(7.7,0)]],
'V':[[ (0,58),(7.9,58),(13.2,18.9),(13.5,18.9),(18.5,58),(26.5,58),(17.2,0),(9,0)]],
'S':[draw((23.1,42),(15.6,41.4),(15.6,47.1,14.6,51.3,11.3,51.3),(8.3,51.3,7.8,48.2,7.8,45.5),(7.8,33.4,23.8,30.8,23.8,14.3),(23.8,3.9,19.8,-.8,11.9,-.8),(3.7,-.8,.1,4.5,0,15.9),(7.6,17.1),(7.7,10.9,8.2,6.6,12.3,6.6),(15.2,6.6,16,9.7,16,13.2),(16,25.9,.4,28.9,.4,44.1),(.4,52.8,4.1,58.6,11.8,58.6),(19.8,58.6,23.2,52.9,23.1,42))]
}
def signface(u,z,d=0):
    return V((6.888-.081*(z-2.88)-.111*(u/.811)**2+d,u,z))
def cowl(u,z,d=0):
    w,f,h=dimensions(z)
    return V((JCT[1]+(f-JCT[1])*(1-(abs(u)/w)**3.08)**(1/3.08)+d,u,z))
def signbox():
    P=Part('Destination  |  Deep drawn brow and seal')
    L=Part('Destination  |  F MARKET & WHARVES')
    G=Part('Destination  |  Glazed roll box')
    rect=(-.756,.756,2.721,3.048)
    def lip_points(q,zs,mixval):
        coords=rr(*inset(rect,q),.115-q,16,72,8)
        if q<0:coords=[(u,z-q*.739*(1-smooth((z-2.721-q)/.108))) for u,z in coords]
        return [cowl(u,z,zs).lerp(signface(u,z,zs),mixval) for u,z in coords]
    prof=[(-.057,-.0015,0),(-.046,.0017,.014),(-.039,.004,.06),(-.024,.004,.30),(-.012,.004,.74),(-.007,.004,.935),
          (0,.003,1),(.006,.002,1),(.010,-.003,1),(.012,-.012,1),(.014,-.009,1),(.018,-.004,1),(.026,-.005,1),(.032,-.012,1),(.034,-.022,1),(.035,-.027,1)]
    rows=[lip_points(*v) for v in prof]
    p=None
    for j,line in enumerate(rows):
        row=[P.vtx(pt) for pt in line]
        if p:
            for i in range(len(p)):
                if j<=4:
                    face=[p[i-1],p[i],row[i],row[i-1]]
                    if min(P.v[a][2] for a in face)<COVE<max(P.v[a][2] for a in face):
                        # Cut the painted belt precisely where it meets the rolled edge.
                        halves=[[],[]]
                        for u,v in zip(face[-1:]+face[:-1],face):
                            z0,z1=P.v[u][2],P.v[v][2]
                            if (z0<COVE)!=(z1<COVE):
                                q=P.vtx(V(P.v[u]).lerp(V(P.v[v]),(COVE-z0)/(z1-z0)))
                                for f0 in halves:f0.append(q)
                            halves[int(z1>=COVE)].append(v)
                        P.face(halves[0],ruby);P.face(halves[1],ivory)
                        continue
                    mat=ivory if (line[i].z+line[i-1].z)*.5>COVE else ruby
                else:mat=[ruby,ruby,ruby,rubyedge,rubyedge,steel,black,rubber,rubber,iron,roll][j-5]
                P.face([p[i-1],p[i],row[i],row[i-1]],mat)
        p=row
    fill(P,signface,inset(rect,.032),.082,-.0259,roll,nx=64,nz=14)
    fill(G,signface,inset(rect,.030),.085,-.009,dome,nx=64,nz=9)
    path_rr(P,signface,inset(rect,.013),.102,-.0055,.00263,nickel,9,60,6)
    path_rr(P,signface,inset(rect,.030),.085,-.0086,.0026,black,9,60,6)
    for u in spaced(-.612,.612,.124):
        for z in (2.723,3.047):
            pip(P,signface(u,z,.0025),normal(signface,u,z),.0053,rubyedge)
    for j in (-1,1):
        for z in [2.827,2.936]:
            pip(P,signface(j*.752,z,.002),normal(signface,j*.752,z),.0053,rubyedge)
    message='FMARKET&WHARVES'
    for ch,x in zip(message,(272,313.5,351.5,385.6,415.4,445.2,469.1,510.3,552.9,597.7,625.1,656.7,683.6,715.6,740.0)):
        glyph(L,signface,[[((x+p[0]-518.)*.002707,2.805+p[1]*.002637) for p in path] for path in alphabet[ch]],-.0256,-.024,legend)
    P.finish();L.finish();G.finish()
info('Cutting gold leaf and destination blind')
numbers();signbox()

# End equipment. Reflector, fluted diffuser, rings and screw heads are built
# at the depth of the real pressing so grazing views carry the silhouette.
def ringwire(P,o,n,r,d,rw,m,ns=72,N=8):
    a,b,n=axes(n)
    tube(P,[V(o)+n*d+r*(a*cos(t)+b*sin(t)) for t in ring(ns)],rw,m,N,True)
def slot(P,o,n,rad,mat,phi=.0):
    a,b,n=axes(n)
    pip(P,o,n,rad,mat,rad*.40,14)
    x=cos(phi)*a+sin(phi)*b; o=o+n*rad*.377
    rod(P,o-x*rad*.59,o+x*rad*.59,rad*.093,iron,6)
def wings():
    W=Part('Pilot lamp  |  Five-feather speed wings')
    def M(u,z,d=0):
        return cowl(u,z,d)
    for sign in (-1,1):
        for j,(r,cut) in enumerate(((.621,.064),(.568,.070),(.501,.069),(.426,.064),(.351,.044))):
            top=1.376-.0415*j;bot=top-.0408
            # Polished wing with a turned-back tip and undercut at the trailing edge.
            def xy(t,q):
                v=(1-cos(t*pi))*.5
                height=mix(bot,top,v)
                outer=r-cut*(1-v**.478)**1.52
                length=mix(.175,outer,q)
                lift=(.004+.031*sin(t*pi)**.78)*(1-.44*q**8)
                return M(sign*length,height,lift)
            qp=seq(0,.88,22)[:-1]+seq(.88,1,13)
            tp=seq(0,1,23)
            W.grid([[xy(t,q) for q in qp] for t in tp],chrome,sign<0)
            for t in (0,1):
                on=[xy(t,q) for q in qp]
                W.grid([on,[p-X*.011 for p in on]],steel,(t==1)!=(sign<0))
            out=[xy(t,1.) for t in tp]
            W.grid([out,[p-X*.005 for p in out],[p-X*.024 for p in out]],nickel,sign<0)
            tube(W,[xy(.531,q)-X*.0011 for q in qp],.0017,nickel,9)
            tube(W,[M(sign*u,bot,.00295) for u in seq(.182,r-cut+.005,14)],.0027,steel,9)
    W.finish()
def lamp():
    o=V((NOSE,0,1.266));n=X
    P=Part('Pilot lamp  |  Enameled bucket and chrome rim')
    L=Part('Pilot lamp  |  Silver reflector and filament')
    G=Part('Pilot lamp  |  Prismatic crown glass')
    turned(P,o,n,[(.214,-.009),(.225,.002),(.226,.012),(.224,.026),(.219,.038),(.212,.048),(.196,.053),(.177,.048),(.175,.022)],rubyedge,112,True)
    turned(P,o,n,[(.209,.032),(.216,.041),(.215,.048),(.211,.059),(.204,.071),(.197,.079),(.187,.083),(.18,.083),(.174,.08),(.171,.076),(.168,.057),(.171,.04)],chrome,144,True)
    ringwire(P,o,n,.214,.051,.0027,steel,114)
    ringwire(P,o,n,.211,.058,.0023,nickel,112)
    turned(P,o,n,[(.172,.046),(.174,.073),(.172,.079),(.167,.081),(.155,.080),(.151,.075),(.149,.066),(.152,.051)],rubber,128,True)
    turned(P,o,n,[(.159,.072),(.158,.080),(.155,.084),(.151,.084),(.148,.081),(.146,.073),(.146,.063)],nickel,128,True)
    for j in (1,-1):
        slot(P,o+V((.08,0,j*.195)),X,.0068,steel,.55*j)
        slot(P,o+V((.063,.204*j,0)),X,.0046,nickel,-.27*j)
    # Silvered bowl. The optic fluting lies at the inner surface of the lens.
    turned(L,o,n,[(s,.012+.060*(s/.149)**1.76) for s in seq(.149,0,25)],mirror,120,cap=False)
    for r in [.033,.071,.104,.132,.142]:
        ringwire(L,o,n,r,.012+.060*(r/.149)**1.76,.00192,nickel,96)
    turned(L,o,n,[(.036,.004),(.037,.031),(.033,.038),(.020,.041)],bronze,56)
    turned(L,o,n,[(.016,.035),(.029,.041),(.032,.053),(.0325,.061),(.029,.073),(.021,.080),(0,.085)],white,60,cap=False)
    def lens_d(r):return .117-.0434*(r/.1485)**2-.001*(r/.1485)**6
    turned(G,o,n,[(r,lens_d(r)) for r in seq(.15,0,31)],dome,120,cap=False)
    for j in range(-12,13):
        y=j*.01162
        v=sqrt(.145**2-y*y)
        zz=seq(-v,v,34)
        def flute_p(t,z):
            u=y+.00571*t
            return o+V((lens_d(hypot(u,z))-.00351-.0044*t*t,u,z))
        G.grid([[flute_p(k,w) for k in seq(-1,1,6)] for w in zz],flute)
        if j<12:
            tube(G,[flute_p(.908,w)-X*.00026 for w in zz],.00095,steel,8)
            tube(G,[flute_p(.621,w)+X*.00037 for w in zz],.00064,legend,7)
    for r in [.049,.078,.140,.147]:
        ringwire(G,o,n,r,lens_d(r)-.0017,.0013,chrome,90)
    for q in (P,L,G):q.finish()
    wings()
def markers():
    # A pair of small amber clearance jewels at the sides of the front cove.
    P=Part('Front  |  Amber clearance jewels')
    for sign in (-1,1):
        M=side(sign);s=6.124;z=2.905
        n=normal(M,s,z,sign>0);p=M(s,z)
        turned(P,p,n,[(.019,-.004),(.0233,-.001),(.0234,.0038),(.0216,.006),(.0196,.0068)],rubber,36)
        turned(P,p,n,[(.0196,.004),(.0218,.007),(.0216,.009),(.0192,.0104),(.017,.0103)],bronze,36)
        turned(P,p,n,[(.0169,.0096),(.0164,.0129),(.0148,.0158),(.0102,.0188),(0,.0201)],[amber_dark,amber,amber,amber],36,cap=False)
        ringwire(P,p,n,.0133,.0162,.0011,amber_dark,32,7)
    P.finish()
    for e,nm in ((1,'Turn'),(-1,'Stop')):
        P=Part(nm+' lamps  |  Painted pods and retaining rims')
        G=Part(nm+' lamps  |  Concentric Fresnel lenses')
        M=endface(e)
        for sign in (-1,1):
            u=(.822 if e==1 else .682)*sign
            z=1.27 if e==1 else 1.32
            normal0=normal(M,u,z)
            n=(.35*normal0+.65*e*X).normalized()
            a,b,n=axes(n)
            o=M(u,z)
            mat=amber if e>0 else redlens
            mat2=amber_dark if e>0 else reddark
            # radius is held through the return and the seating groove
            turned(P,o,n,[(.085,-.039),(.097,-.022),(.101,-.003),(.1,.013),(.096,.025),(.088,.032)],rubyedge,70)
            turned(P,o,n,[(.095,.012),(.099,.024),(.098,.036),(.096,.045),(.091,.052),(.084,.053),(.078,.05),(.075,.045),(.076,.034)],black if e>0 else ruby,76,True)
            ringwire(P,o,n,.088,.0525,.0031,steel,80,9)
            ringwire(P,o,n,.080,.051,.0026,nickel,76,9)
            for t in [0,pi*.5,pi,pi*1.5]:
                center=o+.09*(cos(t)*a+sin(t)*b)+n*.053
                slot(P,center,n,.00585 if sin(t)**2>.45 else .0046,nickel,t+.27)
            turned(G,o,n,[(.079,.04),(.079,.051),(.077,.062),(.074,.065),(.070,.070),(.055,.077),(.035,.082),(0,.086)],mat2,72,cap=False)
            for i in range(11):
                r=.074-.0061*i
                def shape(r):return .089-.023*(r/.074)**2
                prof=[(r,shape(r)-.0012),(r-.0005,shape(r)+.00055),(r-.0021,shape(r)+.0022),
                      (r-.004,shape(r)+.0022),(r-.0058,shape(r)-.00021),(r-.0061,shape(r)-.0013)]
                turned(G,o,n,prof,[mat2,mat,mat,mat,mat2],84,cap=False)
            pip(G,o+n*.088,n,.009,mat,.0037,28)
            turned(G,o,n,[(r,.0924-.0257*(r/.075)**2) for r in seq(.076,0,16)],dome,76,cap=False)
        P.finish();G.finish()
def retriever():
    P=Part('Retriever  |  Cast drum, mounting ears and clips')
    D=Part('Retriever  |  Spool, central boss and fasteners')
    o=V((-TAIL,0,1.218));n=-X;a=-Y;b=Z
    M=local(o,a,b,n)
    # Concentric sprung drum against the rear apron
    turned(P,o,n,[(.304,-.019),(.327,-.005),(.334,.008),(.333,.028),(.327,.048),(.314,.069),(.302,.079),(.283,.081),(.240,.077)],iron,120)
    turned(P,o,n,[(.313,.062),(.318,.070),(.316,.075),(.311,.083),(.307,.084),(.304,.082),(.303,.078),(.303,.065)],black,120,True)
    turned(P,o,n,[(.234,.075),(.248,.08),(.249,.087),(.246,.091),(.234,.093),(.227,.091),(.222,.084),(.221,.079)],black,112,True)
    turned(P,o,n,[(.228,.073),(.224,.079),(.218,.082),(.206,.084),(.126,.086),(.051,.086)],iron,120)
    ringwire(P,o,n,.221,.084,.00285,steel,104)
    for i,t in enumerate(ring(12)):
        y=a*cos(t)+b*sin(t);x=-a*sin(t)+b*cos(t)
        if i%3==0:
            block(P,o+y*.319+n*.014,x,y,-n,.066,.119,.038,.012,black,.004)
            bolt(D,o+y*.355+n*.034,n,.0108,steel,black)
        if i%2==0:
            block(P,o+y*.309+n*.081,x,y,-n,.043,.066,.015,.007,black,.003)
        bolt(D,o+y*(.284 if i%2==0 else .29)+n*(.086 if i%2==0 else .080),n,.009,steel,black)
        if i%2==0:bolt(D,o+y*.24+n*.093,n,.0082,iron,black)
    turned(D,o,n,[(.101,.082),(.099,.09),(.094,.096),(.077,.097),(.073,.095)],black,82)
    turned(D,o,n,[(.075,.089),(.075,.095),(.073,.101),(.069,.106),(.061,.109),(.049,.109),(.041,.105),(.038,.101)],steel,84)
    ringwire(D,o,n,.059,.109,.00236,nickel,72)
    turned(D,o,n,[(.043,.096),(.039,.108),(.036,.112),(.025,.113),(.019,.11)],nickel,64)
    turned(D,o,n,[(.022,.107),(.019,.112),(.015,.112),(.013,.109)],black,40)
    turned(D,o,n,[(.013,.108),(.011,.111),(.008,.1115)],steel,6,flat=True)
    P.finish();D.finish()
info('Turning the lamp hardware and retriever')
lamp();markers();retriever()

# Twin polished pantographs, including pivot feet, link pins and
# sprung blade carriers following the compound curve of each screen.
def wipers():
    M=endface(1)
    for i,(base_u,blade_u) in enumerate([(-.569,-.128),(.503,.934)]):
        A=Part(('Near' if i==0 else 'Far')+' screen  |  Pantograph and wiper blade')
        z0=1.716;zend=2.149
        x0=base_u;x1=blade_u
        n=normal(M,x0,z0)
        pos=M(x0,z0,.006)
        y=Z.cross(n).normalized();z=n.cross(y)
        block(A,pos+n*.004,y,z,n,.075,.063,.021,.012,steel,.0029)
        block(A,pos+n*.014,y,z,n,.064,.054,.012,.009,nickel,.0023)
        for a in (-1,1):
            for b in (-1,1):
                slot(A,pos+n*.021+y*(.023*a)+z*(.018*b),n,.0052,steel,.54*a*b)
        turned(A,pos,n,[(.022,.014),(.021,.029),(.017,.037),(.014,.045)],black,30)
        armroot=pos+n*.055
        bladefoot=M(x1,zend,-.038)
        bn=normal(M,x1,zend)
        armend=bladefoot+bn*.066
        for j in (-1,1):
            e0=armroot+y*(j*.0152)
            e1=armend+Y*(j*.0152)
            line=e1-e0
            v=line.normalized();ab=n.cross(v).normalized();q=v.cross(ab)
            for a,b,width,depth,mat in [(.002,.213,.016,.012,chrome),(.208,.906,.010,.009,nickel),(.895,.988,.015,.010,chrome)]:
                block(A,e0+line*((a+b)/2),v,ab,q,line.length*(b-a),width,depth,width*.32,mat,.0022)
            rod(A,e0+line*.052+n*.0055,e0+line*.56+n*.006,.00275,chrome,12,.00065)
            rod(A,e0+line*.17-n*.002,e0+line*.31-n*.002,.0076,steel,14,.0015)
            for o,axis in [(e0,n),(e1,bn)]:
                rod(A,o-axis*.018,o+axis*.007,.0118,nickel,20,.0024)
                bolt(A,o+axis*.008,axis,.0072,steel,nickel)
        bolt(A,armroot+n*.004,n,.0097,nickel,steel)
        def path(z,d):return M(x1+.0038*(z-zend),z,d)
        line=spaced(zend-.206,zend+.190,.011)
        tube(A,[path(t,-.0336) for t in line],.0049,rubber,10)
        tube(A,[path(t,-.0260) for t in line],.0049,black,10)
        tube(A,[path(t,-.0220) for t in line],.0033,chrome,9)
        for j in (-1,1):
            rod(A,path(zend+j*.161,-.026),path(zend+j*.161,-.014),.006,nickel,14)
            tube(A,[path(zend+j*s,-.014+.020*cos(s/.161*pi*.5)) for s in seq(0,.161,16)],.00355,nickel,9)
            rod(A,path(zend+j*.065,-.022),path(zend+j*.065,.003),.0039,steel,12)
        rod(A,bladefoot,armend+bn*.001,.0088,steel,17,.0019)
        block(A,armend-bn*.008,Y,Z,X,.051,.020,.014,.008,nickel)
        slot(A,armend+bn*.004,bn,.0074,black,1.917)
        A.finish()
wipers()

# Ventilators. Cross sections change in width and height independently.
# Slot walls have real depth and each grille opens into a shadowed plenum.
VENTPOS=(3.364,.958,-1.341)
KVENT=2.91
def ventHW(x):
    if x<.302:
        w=hermite(x,[(-.635,.058,.13),(-.38,.100,.206),(-.036,.183,.215),(.302,.232,0)])
        h=hermite(x,[(-.635,.023,.337),(-.348,.122,.355),(.017,.231,.192),(.302,.259,0)])
        return w,h
    u=(x-.302)/.335
    return .232*max(.000001,1-u**2.41)**.495,.259*max(.000001,1-u**2.06)**.495
def ventilator(j,center):
    P=Part(f'Ventilator {j}  |  Pressed teardrop, grilles and sockets')
    B=Part(f'Ventilator {j}  |  Foot gasket and internal baffle')
    threshold=.713
    bottom=PEAK+.02
    lo,hi=-.635,.637
    start,end=-.089,.445
    div=seq(start,end,15)
    def vent(k,s,v,d=0):
        w,h=ventHW(s)
        return V((center+s,k*(w*max(0.,1-v**KVENT)**(1/KVENT)+d),bottom+h*v))
    def nv(k,s,v):
        w,h=ventHW(s)
        vy=max(.0,1-v**KVENT)**(1/KVENT)
        w0,h0=ventHW(s-.0002);w1,h1=ventHW(s+.0002)
        dydx=(w1-w0)/.0004*vy
        dzdx=(h1-h0)/.0004*v
        fy=vy**(KVENT-1)/w; fz=v**(KVENT-1)/h
        return V((-fy*dydx-fz*dzdx,k*fy,fz)).normalized()
    def tile(k,xs,vs):
        C=None
        for v in vs:
            Q=[P.vtx(vent(k,x,v),nv(k,x,v)) for x in xs]
            if C:P.strip(C,Q,ivory,k>0)
            C=Q
    def gridlight(k,a,b,low,high):
        edge=rr(a,b,low,high,.009,6,1,3,True)
        levels=[(0,0),(.0005,.0006),(.0018,.0001),(.0026,-.0014),(.0029,-.005),(.0032,-.0146)]
        # In v, offsets are expressed as a fraction of cowl height.
        last=None
        for i,(q,d) in enumerate(levels):
            w,h=ventHW((a+b)*.5)
            outer=(a+.0027+q,b-.0027-q,low+.004/h+q/h,high-.004/h-q/h)
            detail=rr(*outer,max(.0009,.0062-q),6,1,3)
            # Scale the small fillets along the arched surface.
            def taller(u,v):
                at=(outer[3]+outer[2])*.5
                r=max(.0009,.0062-q)
                if v>outer[3]-r:return outer[3]-(outer[3]-v)/h
                if v<outer[2]+r:return outer[2]+(v-outer[2])/h
                return mix(outer[2]+r/h,outer[3]-r/h,(v-outer[2]-r)/(outer[3]-outer[2]-2*r))
            ids=[P.vtx(vent(k,s,taller(s,v),d),nv(k,s,taller(s,v)) if i==0 else None) for s,v in detail]
            if i==0:
                last=[P.vtx(vent(k,s,v),nv(k,s,v)) for s,v in edge]
            P.strip(last,ids,[ivory,ivory,ivory,cream,panelseam,groove][i],k>0,True)
            last=ids
    sa=seq(lo,start,38)
    sb=seq(end,.548,15)[:-1]+[.548+.089*sin(t) for t in seq(0,.4971*pi,35)]
    xs=sa[:-1]+[v for a,b in zip(div,div[1:]) for v in seq(a,b,3)[:-1]]+sb
    for k in (-1,1):
        rev=k>0
        tile(k,sa,seq(0,threshold,16));tile(k,sb,seq(0,threshold,16))
        tile(k,seq(start,end,47),[0,.052,.11])
        for a,b in zip(div,div[1:]):
            for low,high in [(.11,.384),(.384,threshold)]:
                gridlight(k,a,b,low,high)
        # In plan the third grille follows the crown of the teardrop.
        # It meets the closed skin on the sloping shoulders.
        gy=.306
        vy=(1-threshold**KVENT)**(1/KVENT)
        vs=[(1-q**KVENT)**(1/KVENT) for q in seq(vy,gy,19)]
        tile(k,xs,vs)
        tip=[(1-q**KVENT)**(1/KVENT) for q in seq(gy,0,12)]
        tile(k,sa,tip);tile(k,sb,tip)
        def top_pt(s,t,d=0):
            return vent(k,s,(1-t**KVENT)**(1/KVENT))+Z*d
        B.grid([[top_pt(s,q,-.020) for s in seq(start-.008,end+.008,42)] for q in seq(0,.343,8)],groove,k<0)
        for a,b in zip(div,div[1:]):
            low=.0;high=gy
            v0=rr(a,b,low,high,.009,6,2,4,True)
            ids=[P.vtx(top_pt(s,t),nv(k,s,(1-t**KVENT)**(1/KVENT))) for s,t in v0]
            for q,z,mat in [(0,.00005,ivory),(.0015,.0005,ivory),(.0024,-.0002,cream),(.0030,-.0036,cream),(.0032,-.017,groove)]:
                rect=(a+.0023+q,b-.0023-q,.004+q,.232*gy-.004-q)
                fillet=rr(*rect,.006-q,6,2,4)
                nxt=[P.vtx(top_pt(s,t/.232,z)) for s,t in fillet]
                P.strip(ids,nxt,mat,k<0,True)
                ids=nxt
        B.grid([[vent(k,s,v,-.020) for s in seq(start-.014,end+.014,25)] for v in seq(.075,.78,10)],groove,rev)
        # Gasket and folded lip. Lower surface is let into the roof.
        profile=[(-.019,PEAK-.017),(-.010,PEAK-.008),(-.007,PEAK+.011),(-.008,PEAK+.017),(-.013,PEAK+.021)]
        B.grid([[(s+center,k*(ventHW(s)[0]+d),z) for s in xs if s<.635] for d,z in profile],rubber,rev)
        tube(P,[vent(k,x,0) for x in xs],.0053,ivory,10)
        tube(B,[vent(k,x,0,-.004)-Z*.0064 for x in xs],.0035,black,9)
        for x in [-.469,.542]:
            tube(P,[vent(k,x,v,-.00043) for v in seq(0,1,26)],.00112,palejoint,7)
        for x in (-.522,-.246,.042,.290,.507):
            pip(P,vent(k,x,0),V((0,k,.58)).normalized(),.0043,ivory,.0023,9)
        # Flanged foot sits on the crown; tapered nose fades into this pressing.
        B.grid([[vent(k,s,0).lerp(V((s+center,0,bottom-.004)),v) for s in xs] for v in [0,1]],black,k<0)
    for x,rev in [(lo,True),(sb[-1],False)]:
        prof=[vent(1,x,v) for v in seq(0,1,14)]+[vent(-1,x,v) for v in seq(1,0,14)[1:]]
        P.face([P.vtx(p) for p in prof],ivory,rev,False)
    w=ventHW(lo)[0]
    block(B,(center+lo+.014,0,PEAK+.004),X,Y,Z,.029,2*w-.007,.029,.006,rubber,.003)
    rod(P,vent(-1,lo,0),vent(1,lo,0),.0052,ivory,12)
    P.finish();B.finish()
def rooftop_hatches():
    A=Part('Canopy  |  Roof inspection covers')
    for x0,y0 in [(4.204,.369),(-4.635,.369)]:
        rect=(x0-.174,x0+.174,y0-.137,y0+.137)
        cover(A,roof_at,rect,.014,-.002,.0036,ivory,nx=8,nz=8,edge=.0015)
        path_rr(A,roof_at,rect,.014,.0023,.00273,palejoint,9,9,8)
        for j in (-1,1):
            for x in spaced(x0-.152,x0+.152,.084):
                roof_rivet(A,roof_at(x,y0+j*.120,.0038),Z,.0072,.0030)
            for y in spaced(y0-.12,y0+.12,.072)[1:-1]:
                roof_rivet(A,roof_at(x0+j*.157,y,.0038),Z,.0072,.0030)
    A.finish()
info('Forming three ventilators')
for i,c in enumerate(VENTPOS,1):ventilator(i,c)
rooftop_hatches()

# Trolley stand: laminated roof pad, swivel, cheeks, pressure spring,
# tapered staff, and the grooved overhead contact in its fork.
PIVOT=V((-3.037,0,3.634))
CONTACT=V((-7.628,0,4.567))
def stand():
    P=Part('Trolley stand  |  Roof pad and swivel')
    H=Part('Trolley stand  |  Anchor and pivot cheeks')
    C=Part('Trolley stand  |  Helical pressure spring')
    x0=-2.737;y0=0
    base=V((x0,0,PEAK))
    # Bonded pad flared over both sides of the crown.
    cover(P,roof_at,(x0-.494,x0+.494,-.233,.233),.024,-.005,.007,cream,nx=11,nz=12,edge=.0025)
    block(P,base+Z*.011,X,Y,Z,.958,.416,.025,.022,rubber,.004)
    block(P,base+Z*.031,X,Y,Z,.942,.405,.024,.018,iron,.004)
    block(P,base+Z*.045,X,Y,Z,.921,.391,.009,.016,black,.0026)
    for sign in (-1,1):
        for u in [-.414,-.238,-.118,.020,.184,.321,.415]:
            bolt(P,base+V((u,sign*.157,.050)),Z,.0148,iron,steel)
        for x in (x0-.456,x0+.456):
            pip(P,roof_at(x,sign*.211,.006),Z,.0092,steel,.004,12)
    block(P,base+Z*.058,X,Y,Z,.756,.192,.037,.037,iron,.004)
    # Left and right stabilizer ribs under the moving parts.
    for sign in (-1,1):
        block(P,base+Y*sign*.078+Z*.082,X,Y,Z,.685,.027,.032,.009,black,.004)
    cen=V((PIVOT.x,0,PEAK+.041))
    turned(P,cen,Z,[(.126,.0),(.141,.013),(.141,.024),(.134,.031),(.109,.036),(.101,.045),(.101,.057),(.124,.060),(.126,.079),(.118,.086),(.104,.09)],black,56)
    ringwire(P,cen,Z,.113,.056,.0048,steel,64,9)
    for a in ring(8):bolt(P,cen+V((cos(a)*.116,sin(a)*.116,.081)),Z,.011,iron,steel)
    turned(P,cen,Z,[(.085,.076),(.096,.098),(.088,.129),(.066,.154),(.061,.181)],iron,52)
    for sign in (-1,1):
        # Cast cheek plates around the square swivel head.
        q=sign*Y
        block(H,PIVOT+q*.071-Z*.045,X,Z,-Y,.113,.203,.029,.028,black,.005)
        block(H,PIVOT+q*.074+Z*.037,X,Z,-Y,.131,.107,.027,.013,iron,.0045)
        block(H,PIVOT+q*.084-Z*.094,X,Z,-Y,.143,.092,.022,.021,iron,.003)
        turned(H,PIVOT+q*.076,q,[(.059,-.014),(.058,.009),(.053,.017),(.045,.021)],black,42)
        turned(H,PIVOT+q*.093,q,[(.038,.0),(.039,.005),(.033,.015)],steel,36)
        bolt(H,PIVOT+q*.105,q,.0274,iron,black)
        for dx in (-.037,.037):
            bolt(H,PIVOT+X*dx+q*.097-Z*.109,q,.0102,black,steel)
            pip(H,PIVOT+X*dx+q*.088+Z*.065,q,.0076,steel,.004,12)
    block(H,PIVOT+Z*.052,X,Y,Z,.139,.181,.068,.014,iron,.004)
    # Spring eyes, lower bearing pedestal and the recoil rod through the helix.
    ua=V((-2.411,0,3.49));ub=PIVOT+X*.051-Z*.009
    vec=(ub-ua).normalized();ex=Y;up=vec.cross(ex).normalized()
    block(H,ua-Z*.052,X,Y,Z,.153,.165,.058,.026,black,.006)
    for sign in (-1,1):
        q=Y*sign
        block(H,ua+q*.050-Z*.022,X,Z,-Y,.088,.12,.022,.041,iron,.0034)
        rod(H,ua+q*.040,ua+q*.074,.044,black,36,.006)
        bolt(H,ua+q*.074,q,.018,nickel,iron)
    rod(C,ua,ub,.0317,steel,32,.003)
    rod(C,ua+vec*.038,ub-vec*.034,.0405,iron,38,.0044)
    for o,n in ((ua,vec),(ub,-vec)):
        turned(C,o,n,[(.042,0),(.047,.023),(.063,.025),(.069,.034),(.069,.046),(.064,.051),(.049,.052)],black,42)
        ringwire(C,o,n,.065,.045,.0045,steel,54)
    aa=ua+vec*.057;bb=ub-vec*.059
    pts=[]
    for t in seq(0,1,446):
        a=TAU*10.65*t+.45
        pts.append(aa.lerp(bb,t)+.0635*(cos(a)*ex+sin(a)*up))
    tube(C,pts,.0155,black,15)
    # Hold-down clevises with keeper pins.
    for u in (.205,.85):
        q=ua.lerp(ub,u)-Z*.090
        block(H,q,X,Y,Z,.039,.198,.026,.008,iron,.003)
        for sign in (-1,1):
            bolt(H,q+sign*Y*.082+Z*.014,Z,.0086,steel,iron)
    # Bonding braid and clamp to the roof plate
    for sign in (-1,1):
        pts=curve([(-3.046,sign*.094,3.55),(-3.004,sign*.163,3.530),(-2.823,sign*.120,3.419),(-2.69,sign*.119,3.411)],19)
        tube(P,pts,.0099,rubber,9)
        bolt(P,pts[-1],Z,.012,iron,black)
    for A in (P,H,C):A.finish()
def polepath(u):
    return PIVOT.lerp(CONTACT,u)+Z*(.034*sin(u*pi))
def pole():
    P=Part('Trolley pole  |  Ferrules and tapered staff')
    D=Part('Trolley pole  |  Fork, contact sheave and guard')
    vec=(polepath(.01)-PIVOT).normalized()
    # The first 500 mm nest in two stepped sleeves.
    turned(P,PIVOT,vec,[(.053,.032),(.056,.078),(.056,.12),(.048,.147),(.048,.216),(.043,.228),(.042,.243),(.042,.347),(.034,.507)],black,45)
    for t,r in [(.133,.053),(.234,.049),(.253,.047),(.515,.041)]:
        turned(P,PIVOT+vec*t,vec,[(r-.004,-.012),(r,-.009),(r,.009),(r-.005,.014)],iron,43)
        ringwire(P,PIVOT,vec,r-.001,t+.008,.0016,steel,47)
    for sign in (-1,1):bolt(P,PIVOT+vec*.178+Y*sign*.044,sign*Y,.0135,black,steel)
    tt=seq(.068,.982,106)
    tube(P,[polepath(t) for t in tt],[.0258-.0076*smooth(t) for t in tt],black,29)
    # Terminal sleeve and two arms reaching around the collector.
    axis=(CONTACT-polepath(.94)).normalized();down=Y.cross(axis).normalized()
    turned(D,CONTACT,axis,[(.023,-.313),(.025,-.308),(.025,-.242),(.031,-.237),(.031,-.193),(.025,-.181),(.022,-.109)],black,36)
    for t in [-.299,-.247,-.216]:
        ringwire(D,CONTACT,axis,.029,t,.0047,steel,36)
    for sign in (-1,1):
        q=sign*Y
        center=CONTACT-axis*.082+q*.032
        block(D,center,axis,down,Y,.202,.029,.016,.012,black,.0038)
        block(D,CONTACT-axis*.17+q*.022,axis,down,Y,.067,.047,.029,.010,iron,.0035)
        bolt(D,CONTACT-axis*.185+q*.037,q,.0105,nickel,black)
        # The line contact is free to swivel within the fork.
        turned(D,CONTACT,q,[(.043,.016),(.046,.028),(.042,.037),(.032,.042)],black,47)
        turned(D,CONTACT,q,[(.025,.036),(.027,.042),(.024,.046),(.017,.048)],steel,42)
        bolt(D,CONTACT+q*.048,q,.0129,nickel,black)
        ringwire(D,CONTACT,q,.073,.013,.0045,iron,59)
    turned(D,CONTACT,Y,[(.064,-.016),(.086,-.019),(.094,-.016),(.097,-.012),(.097,-.008),(.090,-.007),(.086,-.003),(.086,.003),(.090,.007),(.097,.008),(.097,.012),(.094,.016),(.086,.019),(.064,.016)],black,87)
    turned(D,CONTACT,Y,[(.087,-.0059),(.0867,.0),(.087,.0059)],bronze,79,cap=False)
    # Trailing loop below the shoe.
    first=CONTACT-axis*.22-Y*.026-Z*.014;last=CONTACT-axis*.050-Y*.028-Z*.056
    knot=CONTACT+X*.097-Y*.026-Z*.307
    loop=curve([first,first-Z*.047-X*.027,knot+X*.066,knot],25)[:-1]
    loop+=curve([knot,knot-X*.072,last-Z*.082,last],28)
    tube(D,loop,.0085,black,12)
    for p in (first,last):
        rod(D,p-Y*.014,p+Y*.02,.015,steel,20,.003)
        bolt(D,p-Y*.014,-Y,.0084,iron,black)
    P.finish();D.finish()
info('Fitting trolley stand and pole')
stand();pole()

# A packed, repeatable brushed grain survives transfer to other renderers.
# Satin faces are mapped along the extrusion on each body side and end.
import numpy as np
def steel_grain():
    count=512
    rng=np.random.default_rng(1051)
    lum=np.zeros((count,count))
    for width,power in [(1,.010),(4,.023),(8,.014),(21,.011),(48,.009)]:
        sample=rng.normal(0,power,(count,width))
        aa=np.arange(count)*width/count;i=np.floor(aa).astype(int);f=aa-i
        lum+=sample[:,i]*(1-f)+sample[:,(i+1)%width]*f
    # short fine scores, offset between groups of brush hairs
    lum+=rng.normal(0,.006,lum.shape)
    lum[::37,:]-=.015
    px=np.ones((count,count,4),np.float32)
    px[:,:,:3]=np.clip(lum[:,:,None]+np.array([.771,.762,.755]),.12,.98)
    img=bpy.data.images.new('Stainless  •  No. 4 finish',width=count,height=count,alpha=False,float_buffer=False)
    img.colorspace_settings.name='sRGB'
    img.pixels.foreach_set(px.ravel());img.update();img.file_format='PNG';img.pack()
    nt=alum.node_tree;tx=nt.nodes.new('ShaderNodeTexImage')
    tx.location=(-588,557);tx.label='Long grain';tx.image=img;tx.interpolation='Linear';tx.extension='REPEAT'
    nt.links.new(tx.outputs['Color'],nt.nodes.get('Principled BSDF').inputs['Base Color'])
    for obj in ext.objects:
        me=obj.data
        if alum not in list(me.materials):continue
        uv=me.uv_layers.new(name='Brushed')
        positions=np.zeros((len(me.vertices),3),np.float32)
        vi=np.empty(len(me.loops),np.int32)
        me.vertices.foreach_get('co',positions.ravel());me.loops.foreach_get('vertex_index',vi)
        direction=1 if 'bumper' in obj.name else 0
        data=positions[:,[direction,2]]/np.array([.86,.202],np.float32)
        uv.data.foreach_set('uv',data[vi].ravel())
    alum.node_tree.nodes.get('Principled BSDF').inputs['Roughness'].default_value=.287
    alum.node_tree.nodes.get('Principled BSDF').inputs['Metallic'].default_value=.904
steel_grain()
def finalise():
    bpy.context.view_layer.update()
    obs=list(ext.objects)
    assert len(obs)==len(scene.objects) and all(ob.type=='MESH' for ob in obs)
    assert any(d.type=='OPTIX' and d.use for d in prefs.devices)
    assert all(img.packed_file for img in bpy.data.images if img.type=='IMAGE')
    assert not bpy.data.libraries
    def extent(olist):
        box=np.array([tuple(ob.matrix_world@V(c)) for ob in olist for c in ob.bound_box])
        return box.min(0),box.max(0)
    a,b=extent([ob for ob in obs if not ob.name.startswith(('Trolley','Ventilator'))])
    assert abs(b[0]-a[0]-14.173)<.00001 and abs(b[1]-a[1]-2.540)<.00001
    roofskin=next(ob for ob in obs if ob.name.startswith('Canopy  |  Crown'))
    assert abs(extent([roofskin])[1][2]-3.353)<.000001
    for ob in obs:
        assert not ob.data.validate(verbose=True,clean_customdata=False),ob.name
    info('Body',a,b,'full extent',extent(obs))
    info(len(obs),'mesh assemblies,',sum(len(ob.data.loop_triangles) for ob in obs),'triangles')
    # Set a useful material-preview opening view without adding a studio rig.
    for area in bpy.context.screen.areas:
        if area.type=='VIEW_3D':
            space=area.spaces.active
            space.lens=61;space.clip_start=.015;space.clip_end=200
            v=space.region_3d
            v.view_perspective='PERSP';v.view_location=(.57,0,1.99);v.view_distance=14.7
            v.view_rotation=V((-14.6,19.9,-3.81)).to_track_quat('-Z','Y')
            space.shading.type='MATERIAL';space.shading.studio_light='studio.exr'
            space.shading.studiolight_background_alpha=0;space.shading.studiolight_rotate_z=.57
            space.shading.studiolight_intensity=1.12;space.overlay.show_overlays=False
    bpy.ops.object.select_all(action='DESELECT')
    ext['length_mm']=14173;ext['width_mm']=2540;ext['roof_skin_mm']=3353
    ext['truck_centres_mm']=[-3467,3467]
    ext['axis_convention']='metres   •   nose +X   •   left +Y   •   up +Z   •   rail Z 0'
    bpy.ops.file.pack_all()
    if 'draft' in ARGS:return
    target=WORK if 'test' in ARGS else ROOT
    bpy.ops.wm.save_as_mainfile(filepath=str(target/'exterior.blend'),compress=True)
    ok=bpy.ops.export_scene.gltf(filepath=str(target/'exterior.glb'),export_format='GLB',
        use_selection=False,export_apply=True,export_lights=False,export_cameras=False,
        export_animations=False,export_materials='EXPORT',export_normals=True,export_texcoords=True,
        export_yup=True,export_image_format='AUTO',export_extras=False)
    assert ok=={'FINISHED'}
    info('Wrote packed coachwork and binary glTF in',target)
finalise()
