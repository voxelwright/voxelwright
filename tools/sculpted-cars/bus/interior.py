"""Transit cabin, standalone master and assembled vehicle. Blender 4.2 LTS.
Run blender --background --factory-startup --python-exit-code 1 -P interior.py -- OUTPUT. PREVIEW=1 saves the assembled proof in interior_work instead.
"""
import bpy,bmesh,os,math,sys
import numpy as np
from math import sin,cos,pi,sqrt,radians,atan2,hypot,exp
from mathutils import Vector as V,Matrix
from pathlib import Path
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
D = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
D.mkdir(parents=True, exist_ok=True)
P=D/'interior_work'
P.mkdir(exist_ok=True)
draft=os.getenv('PREVIEW')
bpy.ops.wm.read_factory_settings(use_empty=True)
S=bpy.context.scene
S.unit_settings.system='METRIC'
S.render.engine='CYCLES'
S.cycles.device='GPU'
prefs=bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type='OPTIX'
prefs.refresh_devices()
for dev in prefs.devices:dev.use=dev.type=='OPTIX'
print('Cycles OptiX', [d.name for d in prefs.devices if d.use],flush=True)
assert any(d.use for d in prefs.devices)
S.cycles.samples=48
S.cycles.use_denoising=True
S.cycles.denoiser='OPTIX'
S.cycles.max_bounces=10
S.cycles.transparent_max_bounces=14
S.cycles.diffuse_bounces=5
S.view_settings.view_transform='AgX'
S.view_settings.look='AgX - Medium High Contrast'
S.world=bpy.data.worlds.new('Diffuse skylight')
S.world.use_nodes=True
S.world.node_tree.nodes.get('Background').inputs[0].default_value=(.65,.65,.69,1)
S.world.node_tree.nodes.get('Background').inputs[1].default_value=.8
bpy.context.preferences.filepaths.save_version=0
C=bpy.data.collections.new('Interior')
S.collection.children.link(C)
def rgb(s):
    return tuple((v/12.92 if v<.04045 else ((v+.055)/1.055)**2.4) for v in (int(s[i:i+2],16)/255 for i in (0,2,4)))
def material(name,c,m=0,r=.4,coat=.0,alpha=1,e=0):
    a=bpy.data.materials.new('Cabin • '+name)
    a.use_nodes=True
    a.diffuse_color=(*rgb(c),alpha)
    a.roughness=r;a.metallic=m
    p=a.node_tree.nodes.get('Principled BSDF')
    for k,v in [('Base Color',(*rgb(c),1)),('Roughness',r),('Metallic',m),('Alpha',alpha),('Coat Weight',coat),('Coat Roughness',.225),('Emission Color',(*rgb(c),1)),('Emission Strength',e)]:
        p.inputs[k].default_value=v
    if alpha<1:a.surface_render_method='BLENDED';a.use_transparency_overlap=True
    return a
ivory=material('Porcelain ceiling','d9d7d2',.07,.405)
opal=material('LED opaline lens','f8f9ff',.04,.31,.09,e=6.8)
alum=material('Natural anodized edging','c1c1c2',.68,.297,.1)
polish=material('Brushed stainless','cfcdc9',.85,.238,.14)
chrome=material('Plated socket heads','e2e1de',.92,.17)
satin=material('Satin steel','979797',.58,.355)
gasket=material('Joint fill','16171a',0,.52)
dark=material('Powder coated frames','262629',.39,.318)
trim=material('Machined trim','676769',.45,.287,.09)
slate=material('Charcoal casework','5f5f60',.19,.425)
wall=material('Heather grey lining','a8a6a6',.09,.47)
edge=material('Stippled seat carriers','646468',.115,.354,.16)
seat=material('Pacific blue • grained vinyl','2b4a7e',.018,.396,.115)
piping=material('Indigo welt','172f54',0,.422)
recess=material('Shadow line','090a0c',0,.73)
yellow=material('Signal yellow enamel','ffc400',.105,.291,.16,e=.18)
strap=material('Safety yellow loop','ffc300',.029,.368,.115,e=.27)
tread=material('Step • ochre grit','ffc21a',.12,.456,e=.08)
rubber=material('Coin rubber • graphite','464649',.01,.551)
deck=material('Longitudinal grip • charcoal','5b5a5e',0,.585)
frost=material('Clear partition • teal','7e9093',.16,.077,.23,.052)
lam=material('Safety edge','538486',.29,.155,.25,.59)
console=material('Instrument hood • PU','333739',.036,.451,.06)
soft=material('Seat • black twill','242529',.015,.576)
thread=material('Pewter stitching','646362',0,.525)
ink=material('Black moulded grips','15161a',.03,.351,.15)
dial=material('Dial ground','1c2022',.06,.355)
white=material('Porcelain legends','eeeeeb',.08,.316,e=.08)
red=material('Safety red','ca3221',.12,.35,.09)
needle=material('Vermilion needles','fe652e',.24,.26,e=.48)
clear=material('Smoked lens','2e4044',.16,.085,.32,.20)
lcd=material('Liquid crystal','13262d',.12,.22,.12)
aqua=material('Backlit LCD','84dfd4',.12,.29,e=.9)
green=material('Ready','5dd788',.1,.24,e=.68)
amber=material('Amber legend','ffad2c',.05,.28,e=.65)
# Periodic surface tiles in metre-based UV coordinates. All maps are embedded.
mapped={}
def tile(mat,n,period,mode,amp):
    rng=np.random.default_rng(8614+n)
    def noise(k):
        freq=np.fft.fftfreq(n)
        a=np.fft.ifft2(np.fft.fft2(rng.standard_normal((n,n)))*np.exp(-20*k*k*(freq[:,None]**2+freq**2))).real
        return np.clip(a/a.std(),-3,3)
    a=noise(.58);b=noise(1.68);c=noise(4)
    if mode=='floor':
        y=np.arange(n)[:,None]*2*pi*28/n
        score=(.5+.5*np.cos(y))**4
        l=.98-.251*score+.082*a+.053*b+.024*c
        h=.105*a+.079*b-.92*score
    elif mode=='twill':
        y,x=np.indices((n,n))
        tw=sin(1)*np.cos(2*pi*(x+y)*85/n)*np.cos(2*pi*(x-y)*85/n)
        h=tw*.20+.1*b+.105*a
        l=1+tw*.076+.072*a+.034*b
    else:
        l=1+.045*a+.031*b+.012*c
        h=.10*a+.155*b+.079*c
    t=mat.node_tree
    p=t.nodes['Principled BSDF']
    def image(name,arr,lin,x,y):
        im=bpy.data.images.new(name,width=n,height=n,alpha=False)
        if lin:im.colorspace_settings.name='Non-Color'
        im.pixels.foreach_set(np.dstack((arr,np.ones((n,n)))).astype(np.float32).ravel())
        im.pack()
        tex=t.nodes.new('ShaderNodeTexImage');tex.image=im;tex.location=(x,y)
        return tex.outputs[0]
    base=np.array(mat.diffuse_color[:3])
    arr=np.clip((1.055*base**(1/2.4)-.055)*l[:,:,None],0,1)
    t.links.new(image(mat.name+' • pigment',arr,False,-630,450),p.inputs['Base Color'])
    norm=np.dstack([np.roll(h,1,1)-np.roll(h,-1,1),np.roll(h,1,0)-np.roll(h,-1,0),np.ones((n,n))])
    tex=image(mat.name+' • relief',.5+.5*norm/np.linalg.norm(norm,axis=2)[:,:,None],True,-730,-130)
    node=t.nodes.new('ShaderNodeNormalMap')
    node.inputs['Strength'].default_value=amp;node.location=(-355,-185)
    t.links.new(tex,node.inputs['Color']);t.links.new(node.outputs[0],p.inputs['Normal'])
    mapped[mat]=(period,mode)
tile(deck,1024,.336,'floor',.64)
tile(seat,512,.147,'seat',.45)
tile(soft,512,.148,'twill',.51)
tile(rubber,512,.211,'rubber',.49)
X=V((1,0,0));Y=V((0,1,0));Z=V((0,0,1));O=V((0,0,0))
def seq(a,b,n):return [a+(b-a)*i/n for i in range(n+1)]
def plane(o,u,v,n=None):
    o=V(o);u=V(u);v=V(v);n=V(n) if n is not None else u.cross(v)
    return lambda x,y,z:o+u*x+v*y+n*z
xy=plane(O,X,Y)
xz=plane(O,X,Z,Y)
yz=plane(O,Y,Z,X)
# Construct linked mesh components grouped by assembly for editing.
class Model:
    def __init__(self):
        self.v=[];self.f=[];self.materials=[];self.slots=[]
    def add(self,m,vs,fs):
        off=len(self.v)
        self.v.extend(vs)
        self.f.extend(tuple(i+off for i in f) for f in fs)
        if m not in self.materials:self.materials.append(m)
        self.slots.extend([self.materials.index(m)]*len(fs))
    def build(self,name,angle=37):
        mesh=bpy.data.meshes.new(name)
        mesh.from_pydata(self.v,[],self.f)
        for mat in self.materials:mesh.materials.append(mat)
        if len(self.materials)>1:mesh.polygons.foreach_set('material_index',np.array(self.slots,dtype=np.int32))
        bm=bmesh.new();bm.from_mesh(mesh)
        bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
        bm.to_mesh(mesh);bm.free();mesh.update()
        mesh.shade_smooth()
        mesh.set_sharp_from_angle(angle=radians(angle))
        for f in mesh.polygons:
            if f.loop_total>4:f.use_smooth=False
        if any(m in mapped for m in self.materials):
            uv=mesh.uv_layers.new(name='UVMap')
            uvdata=np.zeros((len(mesh.loops),2),dtype=np.float32)
            for f in mesh.polygons:
                m=self.materials[f.material_index]
                if m not in mapped:continue
                size,mode=mapped[m]
                k=max(range(3),key=lambda j:abs(f.normal[j]))
                for li in f.loop_indices:
                    x,y,z=mesh.vertices[mesh.loops[li].vertex_index].co
                    if mode=='seat':u,v=(y,z-x) if k!=1 else (x,z)
                    else:u,v=[(y,z),(x,z),(x,y)][k]
                    uvdata[li]=(u/size,v/size)
            uv.data.foreach_set('uv',uvdata.ravel())
        return mesh
def instance(mesh,name,pos=(0,0,0),rz=0):
    o=bpy.data.objects.new(name,mesh);C.objects.link(o)
    o.location=pos;o.rotation_euler.z=rz
    return o
M=Model()
def finish(name,template=False,angle=37):
    global M
    mesh=M.build(name,angle);M=Model()
    return mesh if template else instance(mesh,name)
def loft(m,rows,loop=False,caps=True):
    cols=len(rows[0]);nr=len(rows)
    assert all(len(r)==cols for r in rows)
    fs=[]
    for i in range(nr if loop else nr-1):
        a=i*cols;b=((i+1)%nr)*cols
        fs.extend((a+j,a+(j+1)%cols,b+(j+1)%cols,b+j) for j in range(cols))
    if not loop and caps:fs.extend((tuple(range(cols-1,-1,-1)),tuple(range((nr-1)*cols,nr*cols))))
    M.add(m,[p for r in rows for p in r],fs)
def rr(w,h,r,n=5):
    radii=(r,)*4 if isinstance(r,(float,int)) else r
    out=[]
    for i,(a,b) in enumerate(((1,1),(-1,1),(-1,-1),(1,-1))):
        rad=min(w*.4999,h*.4999,max(.00001,radii[i]))
        out.extend(((w*.5-rad)*a+rad*cos(t),(h*.5-rad)*b+rad*sin(t)) for t in seq(i*pi/2,(i+1)*pi/2,n))
    return out
def path2(F,u,v,z,ps):return [F(u+x,v+y,z) for x,y in ps]
def bevel(a,b,r,n=3):
    if r<.00001:return [(a,0),(b,0)]
    r=min(r,(b-a)*.495)
    return [(a+r*(1-cos(t)),r*(1-sin(t))) for t in seq(0,pi/2,n)]+[(b-r*(1-cos(t)),r*(1-sin(t))) for t in seq(pi/2,0,n)]
def pad(m,F,u,v,w,h,r,a,b,fil=0,n=5):
    corners=[r]*4 if isinstance(r,(float,int)) else r
    fil=min(fil,min(corners)*.95,w*.49,h*.49)
    loft(m,[path2(F,u,v,z,rr(w-2*d,h-2*d,[k-d for k in corners],n)) for z,d in bevel(a,b,fil)])
def ring(m,F,u,v,w,h,r,a,b,width,fil=0,n=5):
    corners=[r]*4 if isinstance(r,(float,int)) else r
    prof=bevel(a,b,min(width*.45,fil))
    prof=prof+[(z,width-d) for z,d in prof[::-1]]
    loft(m,[path2(F,u,v,z,rr(w-2*d,h-2*d,[max(.0001,k-d) for k in corners],n)) for z,d in prof],True)
def box(m,c,d,b=.0,F=xy):
    x,y,z=c;w,h,t=d
    if b:pad(m,F,x,y,w,h,min(w*.49,h*.49,b*1.09),z-t/2,z+t/2,b,4)
    else:loft(m,[[F(x+s*w/2,y+k*h/2,z+j*t/2) for s,k in ((1,1),(-1,1),(-1,-1),(1,-1))] for j in (-1,1)])
def strip(m,F,x1,x2,y1,y2,a,b,r=0):
    box(m,((x1+x2)/2,(y1+y2)/2,(a+b)/2),(x2-x1,y2-y1,b-a),r,F)
def poly(m,F,ps,a,b):
    loft(m,[path2(F,0,0,z,ps) for z in (a,b)])
def circle(r,n):return [(r*cos(2*pi*i/n),r*sin(2*pi*i/n)) for i in range(n)]
def disc(m,F,x,y,a,b,r,n=24,fil=0):
    loft(m,[path2(F,x,y,z,circle(r-d,n)) for z,d in bevel(a,b,fil,2)])
def shaft(m,a,b,r,n=24,fil=0):
    a=V(a);b=V(b);d=b-a;t=d.normalized()
    u=t.orthogonal().normalized();v=t.cross(u)
    disc(m,plane(a,u,v,t),0,0,0,d.length,r,n,fil)
def rounded(ps,r,n=7):
    ps=list(map(V,ps))
    out=[ps[0]]
    for a,b,c in zip(ps,ps[1:],ps[2:]):
        seg=min(r,(a-b).length*.47,(c-b).length*.47)
        u=b+(a-b).normalized()*seg;v=b+(c-b).normalized()*seg
        out.extend(u*(1-t)**2+b*2*t*(1-t)+v*t*t for t in seq(0,1,n))
    return out+[ps[-1]]
def tube(m,ps,r,n=14,bend=0,loop=False,axis=None):
    if len(ps)==2:return shaft(m,*ps,r,n)
    ps=rounded(ps,bend) if bend else list(map(V,ps))
    sections=[];u=axis
    for i,p in enumerate(ps):
        t=(ps[(i+1)%len(ps)] if i+1<len(ps) or loop else p)-(ps[i-1] if i or loop else p)
        t.normalize()
        if u is None:u=t.orthogonal()
        v=t.cross(u).normalized();u=v.cross(t)
        sections.append(path2(plane(p,u,v),0,0,0,circle(r,n)))
    loft(m,sections,loop)
def hoop(m,F,u,v,d,R,r,n=40,k=10):
    loft(m,[[F(u+(R+r*cos(t))*cos(a),v+(R+r*cos(t))*sin(a),d+r*sin(t)) for t in seq(0,2*pi,k)[:-1]] for a in seq(0,2*pi,n)[:-1]],True)
def screw(F,x,y,z,r=.005):
    disc(chrome,F,x,y,z-.0005,z+.0017,r,14,.0006)
    disc(dark,F,x,y,z+.0016,z+.0019,r*.425,6)
def glyph(m,F,s,u,v,z,size,width=0):
    # Convert typesetting to indexed geometry and keep no font dependency.
    data=bpy.data.curves.new('Typesetter','FONT')
    data.body=s;data.align_x='CENTER';data.align_y='CENTER';data.resolution_u=4
    ob=bpy.data.objects.new('Typesetter',data);C.objects.link(ob)
    dg=bpy.context.evaluated_depsgraph_get();dg.update()
    temp=bpy.data.meshes.new_from_object(ob.evaluated_get(dg))
    coords=[tuple(vv.co) for vv in temp.vertices]
    if coords:
        xs,ys,_=zip(*coords)
        sy=size/(max(ys)-min(ys))
        sx=(width/(max(xs)-min(xs))) if width else sy
        vs=[F(u+(x-(max(xs)+min(xs))/2)*sx,v+(y-(max(ys)+min(ys))/2)*sy,z) for x,y,_ in coords]
        fs=[]
        for tri in temp.loop_triangles:
            a,b,c=tri.vertices
            if (V(vs[a])-V(vs[b])).cross(V(vs[c])-V(vs[b])).length>2e-13:
                fs.append(tuple(tri.vertices))
        used=sorted(set(k for f in fs for k in f))
        ix={k:i for i,k in enumerate(used)}
        if fs:M.add(m,[vs[k] for k in used],[tuple(ix[k] for k in f) for f in fs])
    bpy.data.objects.remove(ob,do_unlink=True)
    bpy.data.curves.remove(data);bpy.data.meshes.remove(temp)

XF,XR=3.757,-3.457
floor=.373
sides=(-1,1)
doors=[(-2.635,-1.413),(4.45,5.658)]


# A one-piece blow-moulded carrier and a dipped, rolled vinyl insert.
# Sections run from the waterfall lip up the lumbar curve into the shoulder.
def seat_surface(mat,section,thickness,fillet,wrap):
    rows=[]
    for j,(x,z,w,crown) in enumerate(section):
        x0,z0,*_=section[max(0,j-1)];x1,z1,*_=section[min(len(section)-1,j+1)]
        length=hypot(x1-x0,z1-z0)
        nx,nz=(z1-z0)/length,(x0-x1)/length
        row=[]
        # Span the centre of the cushion so its concavity is real geometry.
        outline=rr(w,thickness,fillet,6)
        contour=[]
        for k,(y,d) in enumerate(outline):
            contour.append((y,d))
            if k in (6,20):
                contour.extend((v,d) for v in seq(y,-y,20)[1:-1])
        for y,d in contour:
            t=2*y/w
            d=d+crown*(.63*t*t+.37*t**4)+wrap*(t**6)
            if mat==seat and z>.458:
                d-=(.008*max(0.,(z-.49)/.017)**2)
            row.append((x+d*nx,y,z+d*nz))
        rows.append(row)
    loft(mat,rows)
seat_surface(edge,[
    (.259,-.041,.380,.0),(.257,-.037,.405,.003),(.251,-.031,.421,.005),(.239,-.025,.433,.008),
    (.215,-.022,.437,.009),(.176,-.021,.438,.009),(.11,-.026,.438,.011),(.024,-.036,.438,.012),
    (-.069,-.042,.438,.013),(-.112,-.041,.438,.014),(-.136,-.036,.438,.015),(-.156,-.026,.438,.016),
    (-.171,-.009,.438,.016),(-.18,.009,.438,.016),(-.185,.031,.438,.018),(-.19,.082,.438,.019),
    (-.199,.145,.437,.02),(-.216,.243,.432,.021),(-.238,.366,.421,.021),(-.253,.458,.410,.018),
    (-.258,.495,.404,.016),(-.26,.512,.400,.014),(-.262,.523,.392,.013)],
    .047,.012,.003)
seat_surface(seat,[
    (.259,-.024,.359,.0),(.257,-.02,.377,.001),(.253,-.013,.392,.003),
    (.246,-.005,.401,.005),(.237,.002,.407,.008),(.221,.008,.409,.009),(.198,.011,.410,.009),
    (.164,.011,.41,.009),(.11,.007,.411,.011),(.045,.000,.411,.012),(-.037,-.008,.411,.013),
    (-.082,-.009,.411,.014),(-.104,-.006,.411,.015),(-.121,.001,.411,.015),
    (-.136,.013,.411,.016),(-.146,.029,.411,.017),(-.152,.051,.411,.018),(-.157,.086,.411,.019),
    (-.166,.148,.409,.021),(-.184,.248,.404,.022),(-.204,.362,.394,.021),(-.217,.443,.385,.019),
    (-.220,.465,.38,.018),(-.221,.475,.377,.0175),(-.222,.485,.368,.017),
    (-.223,.493,.356,.016),(-.224,.5,.337,.015),(-.22445,.504,.317,.0145),
    (-.2247,.506,.303,.0142),(-.22485,.507,.289,.014)],
    .027,.0125,.004)
# Hand aperture has its own tapered pull rail. The curved shoulder follows the shell.
def handle(u,v,d):
    return (-.268-(v-.542)*.145+.015*(u/.203)**2+d,u,v)
def handle_loop(w,h,r,z,d):
    ps=rr(w,h,r,10);row=[]
    for k,(u,v) in enumerate(ps):
        row.append(handle(u*(1-(v+z-.534)*.48),v+z,d))
        if k in (10,32):
            row.extend(handle(a*(1-(v+z-.534)*.48),v+z,d) for a in seq(u,ps[k+1][0],16)[1:-1])
    return row
prof=[]
for d,k in bevel(-.021,.023,.008,4):
    prof.append(handle_loop(.398-2*k,.112-2*k,[.057-k,.057-k,.013-k,.013-k],.541,d))
for d,k in bevel(-.021,.023,.006,4)[::-1]:
    prof.append(handle_loop(.257+2*k,.046+2*k,[.022+k,.022+k,.009+k,.009+k],.552,d))
loft(edge,prof,True)
pad(edge,xy,.009,0,.463,.437,(.031,.024,.024,.031),-.09,-.04,.01,6)
for s in sides:
    f=plane((0,s*.219,0),X,Z,s*Y)
    poly(edge,f,[(-.216,-.079),(.182,-.079),(.204,-.046),(.075,-.038),(-.113,-.044),(-.173,.0),(-.196,.147)],-.029,-.001)
    screw(f,-.181,-.05,-.0008,.0095)
    disc(dark,f,-.181,-.05,.0007,.00115,.0035,6)
# Recessed mounting feet and backside scuff plate with fixing screws.
back=plane((-.237,0,.217),-Y,V((-.172,0,.985)),V((-.985,0,-.172)))
pad(trim,back,0,.004,.326,.369,.036,-.009,.008,.004,7)
pad(edge,back,0,.004,.319,.362,.034,.005,.009,.0019,7)
for s in sides:
    for z in (-.143,.15):screw(back,.135*s,z,.009,.004)
    pad(dark,xy,0,s*.14,.296,.041,.006,-.111,-.084,.005)
passenger=finish('Passenger • contoured blue bucket',True,42)
def chair(name,x,y,z,ang=0):
    return instance(passenger,'Seat • '+name,(x,y,z),ang)
# Continuous low-floor saloon, inlaid borders and two raised rear treads.
# The deck is open around each deep wheel return.
for a,b,span in [(-2.682,3.108,1.176),(3.108,4.406,.731),(4.406,5.663,1.176)]:
    ylo=-span
    if a==4.406:ylo=-1.126
    if a<0:
        strip(deck,xy,a,b,-1.125,span,.358,floor)
        strip(deck,xy,-1.407,b,-span,-1.125,.358,floor)
        strip(deck,xy,a,-2.64,-span,-1.125,.358,floor)
    else:strip(deck,xy,a,b,ylo,span,.358,floor)
for i,(a,b) in enumerate(doors):
    xc=(a+b)*.5;w=b-a
    strip(deck,xy,a+.056,b-.056,-1.184,-1.121,.35,floor-.001)
    strip(alum,xy,a+.052,b-.052,-1.170,-1.064,floor-.001,floor+.004,.001)
    strip(tread,xy,a+.066,b-.066,-1.163,-1.081,floor+.003,floor+.007,.001)
    for y in (-1.157,-1.147,-1.095,-1.086):
        shaft(yellow,(a+.07,y,floor+.007),(b-.07,y,floor+.007),.00115,8)
    for x in (a+.078,b-.078):
        for y in (-1.122,-1.073):screw(xy,x,y,floor+.007,.004)
    strip(rubber,xy,a+.043,b-.043,-1.069,-.666,floor-.003,floor+.002,.001)
    for j in range(2):
        ring(alum,xy,xc,-.866,w-.105-j*.025,.404-j*.026,.025-j*.011,floor+.001,floor+.003,.004,.0005)
    for x in (a+.109,b-.109):
        pad(dark,xy,x,-.714,.044,.026,.006,floor+.002,floor+.004,.0007)
        screw(xy,x,-.714,floor+.004)
finish('Saloon • ribbed low floor and door thresholds')
# The fitted wheelhouse wraps sit outside the rolling envelopes.
for s in sides:
    outer=1.184;inner=.73
    f=plane((XF,0,0),X,Z,Y*s)
    def arch(r):
        return [(-r,.36),(-r,.502)]+[(r*cos(a),.502+r*sin(a)) for a in seq(pi,0,64)[1:]]+[(r,.36)]
    poly(slate,f,arch(.637),inner,inner+.021)
    loft(rubber,[path2(f,0,0,d,arch(.64)+arch(.613)[::-1]) for d in (inner+.006,outer)])
    for y in (inner+.01,outer-.026):
        tube(trim,[f(u,z,y) for u,z in arch(.64)],.0065,10,axis=s*Y)
    tube(alum,[f(u,z,inner-.002) for u,z in arch(.619)],.006,10,axis=s*Y)
    for a in seq(0,pi,10):screw(plane((XF,s*inner,.502),X,Z,-s*Y),.592*cos(a),.592*sin(a),.0001,.006)
    # Curved top rub strip and flat service ledge.
    pad(slate,xy,XF,s*.953,.785,.455,.042,1.146,1.171,.009)
    pad(rubber,xy,XF,s*.955,.764,.435,.036,1.17,1.177,.003)
    for x in [XF-.345,XF+.345]:
        box(slate,(x,s*.955,1.094),(.044,.412,.134),.006)
        for y in (.773,1.13):screw(xy,x,s*y,1.177,.006)
    finish('Wheel tub • steer '+('left' if s>0 else 'right'))
# Rear steps and inset safety nosing
rear=.775
for i,(x1,x2,z,y) in enumerate([(-2.98,-2.68,.573,1.165),(-5.774,-2.98,rear,1.165)]):
    z0=floor if not i else .573
    inside=.467
    strip(deck,xy,x1,x2,-inside,inside,z-.041,z)
    strip(slate,yz,-inside,inside,z0-.01,z-.005,x2-.034,x2,.004)
    strip(alum,yz,-inside,inside,z-.036,z,x2,x2+.006,.001)
    strip(tread,yz,-inside+.01,inside-.01,z-.029,z-.004,x2+.005,x2+.007,.0009)
    strip(tread,xy,x2-.047,x2+.004,-inside+.004,inside-.004,z-.001,z+.004,.0015)
    for y0 in (-.429,0,.429):screw(yz,y0,z0+.033,x2,.005)
    for y0 in (-.445,.445):screw(xy,x2-.026,y0,z+.004,.004)
for s in sides:
    f=plane((0,0,0),X,Z,-Y*s)
    # Aisle-facing sides of the enclosed rear wheel pods.
    strip(slate,f,-4.228,-2.688,.37,1.133,-.486,-.462,.008)
    strip(trim,f,-4.223,-2.69,1.098,1.134,-.465,-.458,.003)
    strip(alum,f,-4.214,-2.984,rear,rear+.024,-.465,-.458,.002)
    for x in seq(-4.15,-2.75,4):
        for z in (.82,1.064):screw(f,x,z,-.462,.005)
    fy=plane(O,Y*s,Z,X)
    strip(slate,fy,.462,1.175,floor,1.133,-2.723,-2.69,.009)
    strip(alum,fy,.463,1.174,floor,floor+.029,-2.696,-2.684,.003)
    pad(trim,fy,.816,.743,.611,.62,.022,-2.692,-2.688,.0015)
    pad(slate,fy,.816,.743,.604,.613,.02,-2.689,-2.687,.0006)
    for y in (.548,1.084):
        for z in (.474,.999):screw(fy,y,z,-2.687,.006)
    for x in (-4.274,-2.692):
        strip(slate,fy,.471,1.171,rear,1.136,x-.02,x,.004)
    ff=plane(O,X,Y*s,Z)
    strip(rubber,ff,-4.28,-2.69,.465,1.171,1.11,1.135,.004)
    strip(deck,ff,-5.775,-4.281,.46,1.172,rear-.03,rear)
    strip(slate,ff,-4.292,-4.256,.464,1.172,rear-.01,1.129,.008)
    strip(slate,ff,-3.844,-2.837,.305,.48,1.068,1.133,.008)
    strip(trim,ff,-3.845,-2.846,.303,.477,1.127,1.135,.002)
finish('Rear saloon • raised aisle, twin wheel cabinets and risers')
# Equipment under the rear settee and the large removable lining panel above it.
strip(slate,yz,-1.151,1.151,.73,2.805,-5.788,-5.722,.022)
pad(wall,yz,0,2.277,2.202,.914,.072,-5.73,-5.711,.008)
ring(trim,yz,0,2.277,2.188,.904,.068,-5.712,-5.708,.01,.0015)
pad(satin,yz,0,2.277,2.165,.881,.054,-5.71,-5.707,.001)
pad(slate,yz,0,2.277,2.158,.874,.052,-5.708,-5.703,.001)
strip(rubber,yz,-1.166,1.166,rear,1.216,-5.722,-5.179,.014)
strip(trim,yz,-1.163,1.163,1.211,1.241,-5.72,-5.172,.005)
strip(alum,yz,-1.163,1.163,rear,rear+.021,-5.194,-5.173,.002)
for y in [-1.035,-.541,0,.541,1.035]:
    for z in [rear+.054,1.168]:screw(yz,y,z,-5.179,.006)
    for z in [1.874,2.679]:screw(yz,y,z,-5.702,.006)
finish('Tail • engine partition and access hatches')
for j in range(5):chair('Rear bench '+str(j+1),-5.397,(j-2)*.451,1.352)
for s in sides:
    side='left' if s==1 else 'right'
    for j,x in enumerate([-3.21,-3.939,-4.672]):
        for k,y in enumerate([.494,.941]):
            chair('Row %02d %s %d'%(j+1,side,k+1),x,y*s,1.25)
        # The first two pairs cantilever past the tub, with a centre seat beam.
        f=plane(O,X,s*Y,Z)
        for k in (-1,1):strip(dark,f,x+k*.111-.016,x+k*.111+.016,.321,1.141,1.11,1.139,.005)
        if j==2:
            strip(slate,f,x-.205,x+.181,.373,1.161,rear,1.116,.012)
            strip(trim,f,x-.212,x+.188,.366,1.162,rear,rear+.021,.004)
    finish('Rear double seat frames • '+side)
    # Longitudinal priority seating in pairs and a centre triple.
    for j in range(9):chair('Side bank %s %02d'%(side,j+1),2.832-.472*j,s*.877,.864,-s*pi/2)
    f=plane(O,X,Z,-s*Y)
    for a,b in [(-1.174,-.247),(-.231,1.161),(1.177,2.103),(2.12,3.06)]:
        strip(rubber,f,a,b,floor,.736,-1.165,-.704,.014)
        strip(trim,f,a,b,.71,.753,-1.167,-.681,.005)
        strip(slate,f,a+.014,b-.014,floor+.021,.708,-.711,-.7,.004)
        strip(alum,f,a,b,floor,floor+.024,-.722,-.691,.004)
        for x in (a+.039,b-.039):
            for z in (.431,.676):screw(f,x,z,-.699,.0055)
        for x in (a+.081,b-.081):
            strip(dark,f,x-.016,x+.016, .735,.751,-1.14,-.727,.006)
    finish('Side bank • plinths and scuff plates '+side)
# Two forward-facing pairs opposite the exit.
for j,x in enumerate((-1.663,-2.391)):
    for k,y in enumerate((.494,.941)):chair('Opposite exit %d %d'%(j+1,k+1),x,y,.872)
    pad(slate,xy,x,.76,.389,.793,.03,floor,.744,.009)
    pad(trim,xy,x,.76,.393,.817,.031,.723,.761,.005)
    pad(alum,xy,x,.76,.401,.799,.032,floor,floor+.02,.005)
    for y in (.4,1.093):
        for z in (.435,.685):screw(yz,y,z,x+.1945,.005)
finish('Exit • seat plinths')
print('Saloon seating and floors ready',flush=True)


# Lining below the cambered window belt and black interior sash extrusions.
def belt(x):
    keys=[(-5.85,1.837),(-5.42,1.777),(-4.34,1.588),(-3.01,1.410),(-2.30,1.352),(-1.59,1.339),(6,1.339)]
    for (a,z0),(b,z1) in zip(keys,keys[1:]):
        if a<=x<=b:return z0+(z1-z0)*(x-a)/(b-a)
    return 1.339
def trimpath(m,F,a,b,z1,z2,d1,d2):
    loft(m,[[F(x,z(x) if callable(z) else z,d) for z,d in [(z1,d1),(z2,d1),(z2,d2),(z1,d2)]] for x in seq(a,b,max(4,int((b-a)*20)))])
for s in sides:
    side='Driver side' if s>0 else 'Curb side'
    F=lambda x,z,d:(x,s*(1.182-max(z-1.4,0)*.025-(d if d>0 else d*.124)),z)
    windows=[(-5.445,-3.727),(-3.727,-1.612),(-1.612,.482),(.482,2.47),(2.47,4.506),(4.506,5.623)] if s>0 else [(-5.445,-3.518),(-3.518,-2.635),(-1.413,.421),(.421,2.467),(2.467,4.45)]
    for a,b in [(-5.748,-4.24),(-4.24,-2.673)]+([(-2.673,-1.391)] if s>0 else [])+[(-1.391,3.094),(3.094,4.422)]+([(4.422,5.647)] if s>0 else []):
        base=1.118 if a<=XF<=b or a<=XR<=b else .366
        if a<-5:base=.747
        trimpath(wall,F,a,b,base,lambda x:belt(x)+.035,-.006,.007)
        trimpath(trim,F,a,b,lambda x:belt(x)+.019,lambda x:belt(x)+.053,.002,.015)
        trimpath(alum,F,a,b,lambda x:belt(x)+.022,lambda x:belt(x)+.049,.011,.0165)
        trimpath(satin,F,a,b,lambda x:belt(x)+.044,lambda x:belt(x)+.055,-.026,.015)
        trimpath(gasket,F,a,b,lambda x:belt(x)+.055,lambda x:belt(x)+.063,-.029,.012)
        trimpath(alum,F,a,b,base+.023,base+.04,.007,.012)
        if base<.5:
            strip(rubber,F,a,b,.36,.674,.004,.009,.002)
            strip(satin,F,a,b,.662,.683,.006,.015,.002)
        for x in seq(a+.026,b-.026,max(1,round((b-a)/.6))):
            screw(F,x,belt(x)-.014,.007,.004)
            if base<.5:screw(F,x,.708,.007,.004)
        for x in (a+.004,b-.004):strip(satin,F,x-.003,x+.003,base,belt(x)+.015,.004,.009,.001)
    # Finish the narrow spaces between the end of each door and the window return.
    if s<0:
        for a,b in ((-2.68,-2.631),(-1.417,-1.383),(4.419,4.458),(5.595,5.617)):
            strip(dark,F,a,b,.355,2.551,.031,.058,.006)
        for a,b in doors:
            if a>0:b=5.583
            u=(a+b)/2
            pad(dark,F,u,2.519,b-a+.029,.142,.012,.06,.113,.009)
            pad(ink,F,u,2.513,b-a-.039,.116,.009,.11,.118,.003)
            for x in [a+.057,u,b-.057]:screw(F,x,2.552,.118)
            for x in [a+.033,b-.033]:
                strip(gasket,F,x-.016,x+.016,.374,2.457,.059,.072,.003)
                for z in (.405,1.334,2.395):screw(F,x,z,.072)
            for x in (u-.14,u+.14):disc(trim,F,x,2.469,.117,.121,.012,16)
    for i,(a,b) in enumerate(windows):
        operator=s==1 and i==len(windows)-1
        route=s==-1 and i==len(windows)-1
        w=b-a
        u=(a+b)/2
        if not operator and not route:
            pad(dark,F,u,2.305,w-.131,.062,.009,-.044,.001,.004)
            pad(ink,F,u,2.318,w-.144,.013,.004,-.016,.006,.002)
            for x in ([u] if w<1.4 else (u-w*.234,u+w*.234)):
                pad(dark,F,x,2.356,.069,.055,.006,-.074,-.004,.004)
                pad(ink,F,x,2.351,.043,.053,.006,-.008,.012,.004)
                pad(trim,F,x,2.334,.053,.01,.003,.005,.019,.002)
                screw(F,x,2.361,.012,.004)
            for x in [u-w*.348,u+w*.348]:
                strip(dark,F,x-.009,x+.009,2.326,2.523,-.071,-.035,.004)
                screw(F,x,2.311,.001)
        if operator:
            pad(ink,F,u-.042,1.949,.045,1.045,.012,-.052,.009,.004)
            pad(dark,F,u-.042,1.846,.047,.184,.011,.004,.032,.006)
            ring(trim,F,u-.042,1.851,.033,.163,.01,.032,.035,.005,.001)
        for x in (a+.031,b-.031):
            if s<0 and min(abs(x-z) for d in doors for z in d)<.06:continue
            pad(dark,F,x,(2.57+belt(x))/2,.059,2.57-belt(x),.008,-.017,.015,.005)
            for z in (belt(x)+.097,2.469):screw(F,x,z,.015,.004)
    for x1,x2 in [(-5.744,-5.441)]+([(5.575,5.61)] if s==1 else []):
        strip(slate,F,x1,x2,belt(x1)-.023,2.618,.001,.049,.01)
    finish(side+' • lining, window reveals and latches')
# Crown and cove: shallow barrel profile, swept turn, inclined lighting trough.
def roofz(y):return 2.819-.062*y*y
def roof_at(x,y,d):return (x,y,roofz(y)-d)
ribs=seq(-5.746,5.415,12)
def roof_profile(y):
    return [(x,y,roofz(y)+dz) for x,dz in [(-5.748,0),(5.418,0),(5.418,.032),(-5.748,.032)]]
loft(ivory,[roof_profile(y) for y in seq(-.729,.729,56)])
for x in ribs:
    loft(ivory,[[roof_at(x+h,y,d) for h,d in [(-.008,0),(-.006,.003),(.006,.003),(.008,0),(.008,-.004),(-.008,-.004)]] for y in seq(-.73,.73,56)])
for s in sides:
    y=s*.399
    strip(ivory,roof_at,-5.735,5.412,y-.009,y+.009,-.002,.003,.0009)
    strip(wall,roof_at,-5.734,5.41,y-.003,y-.001,.002,.0036,.0003)
    profile=[(.672,2.792),(.698,2.782),(.715,2.777),(.733,2.767),(.752,2.749),(.782,2.704),(.80,2.685),(.831,2.668),(.887,2.64),(1.01,2.58),(1.066,2.559),(1.101,2.554),(1.118,2.554),(1.118,2.68),(1.088,2.821),(.672,2.843)]
    f=plane(O,Y*s,Z,X)
    poly(ivory,f,profile,-5.739,5.415)
    for x in ribs[:-1]:
        tube(alum,[f(u,z,x) for u,z in profile[:13]],.0047,9,axis=X)
    for y,z,r,m in [(.733,2.762,.0054,alum),(.764,2.719,.004,satin),(1.083,2.554,.004,alum),(1.111,2.554,.005,dark)]:
        shaft(m,(-5.74,y*s,z),(5.415,y*s,z),r,12)
    F=plane((0,s*.924,2.621),X,(0,s*.899,-.438),(0,-s*.438,-.899))
    strip(alum,F,-5.739,5.413,-.135,.135,-.027,.015,.006)
    strip(trim,F,-5.731,5.412,-.111,.111,.012,.018,.002)
    strip(ivory,F,-5.718,5.403,-.09,.09,.015,.022,.003)
    for j in sides:
        strip(polish,F,-5.738,5.411,.111*j-.006,.111*j+.006,.015,.024,.003)
        strip(satin,F,-5.739,5.414,.133*j-.003,.133*j+.003,.012,.02,.002)
    for a,b in zip(ribs,ribs[1:]):
        x=(a+b)*.5
        pad(opal,F,x,0,b-a-.025,.151,.023,.021,.033,.004,6)
        for j in sides:screw(F,a+.026,.121*j,.015,.0043)
        pad(alum,F,a+.005,0,.02,.254,.007,.021,.035,.004)
    # Narrow distribution rail with shadowed outlets.
    strip(satin,roof_at,-5.732,5.413,s*.652-.035,s*.652+.035,-.004,.013,.003)
    for a,b in zip(ribs,ribs[1:]):
        x=(a+b)*.5
        pad(slate,roof_at,x,s*.653,b-a-.042,.04,.007,.012,.014,.0008)
        for j in sides:strip(dark,roof_at,a+.034,b-.034,s*.653+j*.009-.005,s*.653+j*.009+.005,.014,.017,.0012)
        screw(roof_at,x,s*.677,.013,.0033)
    finish('Headliner • '+('left' if s>0 else 'right')+' lighting cove')
# Ceiling air inlets, with real square grille reeds and a black recessed background.
for j,x in enumerate([-4.36,-2.498,-.642,1.219,3.079,4.939]):
    small=j%2
    l=.179 if small else .406;w=.53 if small else .449
    pad(trim,roof_at,x,0,l+.029,w+.032,.021,.001,.013,.002,5)
    pad(ivory,roof_at,x,0,l+.024,w+.027,.018,.012,.016,.001,5)
    pad(recess,roof_at,x,0,l-.021,w-.025,.009,.015,.018,.001,4)
    for pos in seq(-l/2+.019,l/2-.019,int(l/.011)):
        strip(wall,roof_at,x+pos-.0014,x+pos+.0014,-w*.5+.012,w*.5-.012,.018,.020)
    for y in seq(-w*.5+.019,w*.5-.019,int(w/(.15 if small else .011))):
        thick=.007 if small else .0014
        strip(ivory if small else wall,roof_at,x-l/2+.01,x+l/2-.01,y-thick,y+thick,.019,.021)
    for k in sides:
        for i in sides:screw(roof_at,x+k*(l*.5-.001),i*(w*.5-.002),.016,.003)
    finish('Headliner • air return %02d'%(j+1))
print('Headliner and panelwork ready',flush=True)


# Continuous stainless rails, die-cast splices, recessed fasteners, stop requests.
rail=2.368
def pole(x,y,b,e,full=True,call=0):
    disc(polish,xy,x,y,b,e,.018,28)
    disc(polish,xy,x,y,e-.012,e+.003,.041,28,.003)
    disc(satin,xy,x,y,e-.042,e-.009,.023,28,.002)
    disc(dark,xy,x,y,e-.041,e-.037,.0235)
    if full:
        pad(polish,xy,x,y,.091,.078,.017,b-.002,b+.009,.0035)
        for k in sides:
            for j in sides:screw(xy,x+k*.032,y+j*.026,b+.009,.0045)
        disc(satin,xy,x,y,b+.008,b+.068,.025,24,.003)
        disc(polish,xy,x,y,b+.063,b+.073,.027,24,.001)
    if call:
        z=1.365
        disc(ink,xy,x,y,z-.178,z+.16,.021,20,.002)
        disc(yellow,xy,x,y,z-.17,z+.153,.022,20,.002)
        f=plane((x,y,z),call*X,Z,-call*Y)
        pad(yellow,f,0,.028,.067,.144,.028,-.019,.037,.009)
        disc(dark,f,0,.03,.036,.046,.024,24,.003)
        disc(red,f,0,.03,.044,.051,.020,24,.003)
        for u in [-.027,.084]:screw(f,0,u,.037,.0035)
        glyph(white,f,'STOP',0,.03,.0514,.006,.027)
def coupling(x,y,z,vertical=True):
    if vertical:
        disc(satin,xy,x,y,z-.054,z+.054,.0228,24,.002)
        for k in sides:
            disc(polish,xy,x,y,z+k*.047-.004,z+k*.047+.004,.0235)
    disc(satin,yz,y,z,x-.052,x+.052,.023,24,.002)
    for k in sides:disc(polish,yz,y,z,x+k*.045-.002,x+k*.045+.002,.0238)
    F=plane((x,y,z),X,Z,-Y*(1 if y>0 else -1))
    screw(F,0,0,.023,.005)
for s in sides:
    y=.552*s
    tube(polish,[(-4.987,s*.361,2.556),(-3.084,s*.361,2.556),(-2.424,y,rail),(4.386,y,rail)],.018,22,.132)
    for x in (4.299,3.094,2.387,1.165,-.237,-1.231,-2.43):
        full=x in (4.299,2.387,1.165,-.237,-1.231)
        if s>0 and x in (-1.231,4.299):full=False
        if s<0 and x==-.237:full=False
        pole(x,y,floor if full else rail-.008,roofz(y),full,s if full and x in (4.299,-1.231) else 0)
        coupling(x,y,rail)
    # Rear hand-grab supports land at the aisle ends of the seat pairs.
    for x in (-3.114,-4.065,-4.806):
        yr=.361*s
        coupling(x,yr,2.556)
        pole(x,yr,2.553,roofz(yr),False)
    disc(polish,yz,s*.361,2.556,-4.997,-4.97,.023,24,.002)
    disc(polish,yz,y,rail,4.35,4.397,.022,24,.002)
    for x in (-3.21,-3.939,-4.672):
        x0=x-.261
        tube(polish,[(x0,.361*s,2.556),(x0,.361*s,2.228),(x0,.288*s,2.132),(x0,.288*s,1.81),(x0,.334*s,1.785)],.0154,20,.038)
        coupling(x0,.361*s,2.556,False)
        disc(chrome,xz,x0,1.785,.295*s-.021,.295*s+.021,.022)
        pad(trim,xz,x0,1.788,.048,.056,.014,.32*s-.016,.32*s+.016,.005)
    finish(('Street' if s>0 else 'Curb')+' • aisle rail and sockets')
# Flexible flat loops with a rolled upper eye, double layers and crimp ferrules.
hoop(strap,yz,0,0,0,.024,.0055,36,10)
for d in (-.007,.007):hoop(yellow,yz,0,0,d,.024,.0055,36,10)
sections=[]
for angle in seq(0,2*pi,66)[:-1]:
    sections.append([(x,(.024+d)*cos(angle),(.024+d)*sin(angle)) for x,d in rr(.025,.009,.0018,3)])
loft(strap,sections,True)
pad(strap,xz,0,-.054,.031,.074,.006,-.011,.011,.003)
pad(yellow,xz,0,-.061,.034,.047,.005,-.012,.012,.003)
for x in sides:screw(plane(O,Y,Z,x*X),0,-.048,.017,.0031)
def bez(a,b,c,d,t):
    return a*(1-t)**3+b*3*(1-t)**2*t+c*3*(1-t)*t*t+d*t**3
p1=[bez(V((.005,-.079)),V((.011,-.141)),V((.052,-.206)),V((.05,-.251)),t) for t in seq(0,1,25)]
p2=[bez(V((.05,-.251)),V((.052,-.301)),V((.026,-.319)),V((0,-.319)),t) for t in seq(0,1,15)[1:]]
path=p1+p2+[V((-y,z)) for y,z in (p1+p2)[::-1][1:]]
rows=[]
for j,(y,z) in enumerate(path):
    dy,dz=path[min(len(path)-1,j+1)]-path[max(0,j-1)]
    a=atan2(dz,dy)
    rows.append([(x,y-sin(a)*d,z+cos(a)*d) for x,d in rr(.023,.009,.0025,3)])
loft(strap,rows)
loop=finish('Flexible hanging strap',True,42)
for s in sides:
    for j,x in enumerate([-4.464,-3.78,-3.273,-2.181,-1.64,-.958,-.49,.13,.682,1.579,2.125,2.715,3.398,3.922]):
        instance(loop,('L' if s>0 else 'R')+' • hand loop %02d'%(j+1),(x,s*(.361 if j<3 else .552),2.556 if j<3 else rail),radians([9,-7,5,-11,8][j%5]*s))
# Drop header above the windshield. The stop annunciator is dark in the reference.
strip(slate,yz,-1.127,1.127,2.495,2.826,5.372,5.575,.019)
strip(satin,yz,-1.122,1.122,2.495,2.529,5.36,5.501,.007)
nos=plane((5.371,0,0),-Y,Z,-X)
pad(trim,nos,0,2.668,1.266,.247,.026,-.01,.018,.008)
pad(ink,nos,0,2.668,1.245,.23,.017,.014,.034,.006)
pad(dial,nos,0,2.669,1.137,.179,.007,.033,.035,.0008)
for k in sides:
    for v in [2.583,2.754]:screw(nos,k*.59,v,.034,.008)
    pad(dark,xy,5.506,k*.561,.227,1.038,.025,2.463,2.5,.007)
    pad(ink,xy,5.496,k*.563,.224,1.022,.021,2.439,2.467,.009)
    shaft(gasket,(5.394,k*.06,2.451),(5.394,k*1.069,2.451),.016,16)
    for y in (.112,.978):
        pad(trim,xy,5.412,y*k,.054,.042,.01,2.436,2.493,.005)
        screw(plane(O,X,-Y,-Z),5.412,-y*k,-2.436,.005)
# Forward dome, tiny lens and mirror bracket.
disc(ivory,xy,5.072,0,2.781,2.824,.066,40,.006)
disc(dark,xy,5.072,0,2.771,2.785,.056,40,.003)
loft(ink,[path2(xy,5.072,0,2.777-.053*sin(t),circle(.052*cos(t),36)) for t in seq(0,pi*.49,14)])
disc(clear,xy,5.072,0,2.722,2.727,.017,24,.001)
disc(lcd,xy,5.072,0,2.721,2.726,.01,20)
for k in sides:shaft(ink,(5.447,.361+k*.107,2.461),(5.447,.361+k*.107,2.396),.011)
pad(ink,nos,-.361,2.38,.305,.098,.018,-.112,-.068,.008)
pad(trim,nos,-.361,2.38,.286,.079,.012,-.072,-.066,.002)
pad(polish,nos,-.361,2.38,.28,.073,.01,-.067,-.064,.0017)
finish('Front header • annunciator, visors, mirror and dome')
print('Stanchions and suspended handholds ready',flush=True)


# Driver platform and three lights of clear, edge-polished partition glass.
platform=.681
corners=[(4.425,1.167),(4.425,.508),(4.607,.314),(5.653,.314),(5.653,1.167)]
poly(slate,xy,corners,floor-.002,platform-.009)
poly(rubber,xy,corners,platform-.01,platform)
strip(tread,xy,4.644,5.483,.314,.355,platform,platform+.004,.001)
strip(alum,xz,4.613,5.621,platform-.035,platform,.306,.32,.003)
strip(alum,xz,4.619,5.628,floor,floor+.026,.308,.32,.004)
for x in (4.691,5.083,5.482):
    for z in [.418,.617]:screw(plane(O,X,Z,-Y),x,z,-.314,.006)
for x in [4.394,4.456]:
    strip(slate,xy,x-.025,x+.025,.725,1.162,floor,.65,.009)
# Rail pivots and tension clamps.
posts=[(4.427,1.124),(4.427,.508),(4.607,.314),(4.808,.314)]
for j,(x,y) in enumerate(posts):
    low=.364 if j==1 else platform
    high=roofz(y) if j==1 else (2.512 if j==0 else 2.354)
    disc(polish,xy,x,y,low,high,.017,24,.001)
    for z in [platform+.007,2.333]:
        disc(satin,xy,x,y,z-.023,z+.023,.021,24,.002)
    if j==1:
        disc(polish,xy,x,y,low,low+.023,.035,24,.003)
        disc(polish,xy,x,y,high-.02,high+.003,.037,24,.003)
    elif j==0:
        box(dark,(x,1.143,2.481),(.087,.031,.13),.006)
    else:
        disc(chrome,xy,x,y,2.347,2.36,.018,24,.003)
for z in (platform+.013,2.351):
    tube(polish,[(x,y,z) for x,y in posts],.016,20,.034)
tube(polish,[(4.35,.552,rail),(4.427,.552,rail),(4.427,.512,2.357)],.016,18,.023)
for j,((x,y),(x1,y1)) in enumerate(zip(posts,posts[1:])):
    d=V((x1-x,y1-y,0));length=d.length;u=d.normalized()
    f=plane((x,y,0),u,Z)
    if j<2:
        strip(alum,f,0,length,platform-.024,platform,.002,.017,.002)
        strip(alum,f,0,length,floor,floor+.025,.001,.018,.002)
        for xp in (.054,length-.054):
            for zp in (.425,.622):screw(f,xp,zp,.001,.005)
    pad(frost,f,length/2,1.518,length-.039,1.586,.024,-.0045,.0045,.0015,7)
    ring(lam,f,length/2,1.518,length-.038,1.587,.024,-.0048,.0048,.002,.00075,7)
    for xp in [.015,length-.015]:
        for z in [.769,1.611,2.257]:
            pad(polish,f,xp,z,.053,.033,.008,-.009,.009,.004)
            screw(f,xp+(.013 if xp<.03 else -.013),z,.009,.0054)
# Forward right stanchion meets the high steering tub.
tube(polish,[(4.299,-.552,rail),(4.361,-.552,rail),(4.4,-.552,2.402),(4.4,-.552,2.5),(4.4,-.661,2.554),(4.4,-1.056,2.554)],.016,20,.043)
shaft(polish,(4.299,-.552,.695),(4.299,-.743,.695),.016)
disc(polish,xz,4.299,.695,-.743,-.707,.032,28,.002)
finish('Operator • fenced dais and laminated safety partition')

# Air suspension seat, slide rails and stacked rubber gaiter.
cx,cy=4.778,.72
def cab(x,y,z):return (cx+x,cy+y,z)
def carbox(mat,x,y,z,w,h,t,r=.01):box(mat,cab(x,y,z),(w,h,t),r)
pad(dark,xy,cx,cy,.418,.465,.044,platform,.704,.006)
for s in sides:
    carbox(trim,0,s*.188,.715,.41,.047,.03,.006)
    for k in sides:screw(xy,cx+k*.171,cy+s*.188,.73,.006)
carbox(gasket,0,0,.833,.311,.341,.228)
for i in range(6):
    z=.725+i*.034
    loft(ink,[path2(xy,cx,cy,z+t,rr(.33+2*k,.373+2*k,.035,5)) for t,k in [(0,0),(.007,.015),(.013,.023),(.018,.023),(.024,.018),(.034,0)]])
carbox(dark,0,0,.951,.398,.447,.079,.015)
for s in sides:
    carbox(trim,0,s*.192,.993,.445,.038,.03,.006)
    carbox(ink,0,s*.227,1.032,.431,.066,.097,.023)
    f=plane((cx,cy+s*.261,0),X,Z,s*Y)
    for j in range(3):
        x=.162-j*.062
        pad(dark,f,x,1.035,.05,.032,.01,-.004,.009,.003)
        pad(trim,f,x,1.038,.039,.017,.005,.008,.015,.003)
    for q in range(2):
        disc(gasket,f,-.159,1.035+q*.12,-.029,.021,.058,32,.006)
        disc(dark,f,-.159,1.035+q*.12,.02,.036,.049,32,.005)
        disc(trim,f,-.159,1.035+q*.12,.036,.039,.015,32,.001)
        screw(f,-.159,1.035+q*.12,.039,.006)
    disc(ink,f,-.18,1.36,-.08,.013,.045,32,.004)
    pad(ink,f,.021,1.379,.422,.059,.028,-.043,.017,.013,8)
    pad(soft,f,.046,1.399,.383,.055,.023,-.048,.02,.016,8)
    disc(dark,f,-.18,1.36,.008,.025,.033,24,.004)
    screw(f,-.18,1.36,.026,.008)
# Moulded seat foam, dished lumbar contour, piping and bolsters.
pad(soft,xy,cx+.048,cy,.486,.484,.082,1.036,1.169,.052,10)
pad(soft,xy,cx+.043,cy,.479,.339,.07,1.114,1.179,.028,8)
for k in sides:
    pad(soft,xy,cx+.019,cy+k*.195,.466,.096,.044,1.082,1.192,.041,9)
    tube(thread,[cab(x,k*.156,z) for x,z in [(-.14,1.174),(.199,1.174),(.253,1.17),(.277,1.129)]],.00145,8,.018)
# Sculpt broad curved rear of seatback to read clearly through the front glass.
backrows=[(1.084,-.151,.337,.104),(1.134,-.172,.455,.133),(1.239,-.179,.486,.136),(1.34,-.187,.475,.128),(1.438,-.199,.441,.111),(1.551,-.22,.431,.106),(1.656,-.244,.432,.117),(1.722,-.25,.426,.113),(1.761,-.254,.39,.101),(1.781,-.255,.347,.072),(1.787,-.255,.324,.045)]
loft(soft,[[cab(x+a+.042*(y/(w*.5))**2,y,z) for a,y in rr(t,w,.046,10)] for z,x,w,t in backrows])
for s in sides:
    tube(thread,[cab(x-t/2+.031,s*w*.41,z) for z,x,w,t in backrows[1:-1]],.00155,7)
    loft(soft,[[cab(x+.022+dx,s*(w*.41+dy),z) for dx,dy in rr(t+.045,.091,.043,8)] for z,x,w,t in backrows[1:-1]])
    shaft(polish,cab(-.254,s*.096,1.741),cab(-.254,s*.096,1.852),.009)
    tube(ink,[cab(x-t/2-.002+.042*(y/(w*.5))**2,y,z) for z,x,w,t in backrows[2:-1] for y in [w*.315*s]],.0024,10)
pad(soft,yz,cy,1.893,.341,.207,.063,cx-.309,cx-.177,.049,10)
tube(ink,[yz(cy+u,1.892+v,cx-.256) for u,v in rr(.343,.21,.063,12)],.0027,10,loop=True,axis=X)
F=plane((cx-.169,cy,1.442),Y,( -.157,0,.987),(.987,0,.157))
pad(soft,F,0,0,.31,.555,.045,-.057,.012,.029,9)
for z in (-.139,.14):shaft(ink,F(-.134,z,.011),F(.134,z,.011),.002,10)
tube(ink,[cab(-.15,-.222,1.017),cab(-.061,-.267,1.187),cab(-.028,-.266,1.234)],.016,12,.024)
carbox(ink,-.027,-.263,1.224,.069,.039,.094,.009)
carbox(red,-.027,-.263,1.268,.053,.033,.019,.005)
finish('Operator • air seat, restraints, armrests and gaiter')
print('Operator station and partition ready',flush=True)


# Fare vault: offset toward the entrance, kicked-back reader and coin slot.
fare=V((5.112,.083,0));yaw=radians(26)
U=V((sin(yaw),-cos(yaw),0));N=V((-cos(yaw),-sin(yaw),0))
A=plane(fare,U,Z,N);B=plane(fare,U,-N,Z)
pad(polish,B,0,0,.272,.318,.022,floor,floor+.021,.005)
pad(dark,B,0,0,.24,.293,.017,floor+.02,.787,.008)
pad(ink,B,0,0,.251,.298,.018,.748,.79,.008)
for s in sides:
    for t in sides:screw(B,s*.12,t*.143,floor+.021,.007)
pad(trim,B,0,0,.261,.317,.021,.78,.813,.006)
pad(satin,B,0,0,.253,.312,.019,.81,1.333,.009)
pad(polish,B,0,0,.258,.315,.016,1.191,1.205,.004)
pad(dark,B,0,0,.254,.314,.015,1.18,1.192,.003)
pad(gasket,A,0,.993,.213,.323,.009,.155,.16,.002)
pad(polish,A,0,.993,.201,.315,.007,.159,.164,.0024)
pad(trim,A,0,.993,.186,.299,.006,.163,.165,.0008)
pad(dark,A,.057,1.08,.057,.079,.006,.165,.172,.001)
disc(chrome,A,.057,1.081,.171,.177,.015,24,.002)
disc(ink,A,.057,1.081,.177,.179,.009,16)
pad(polish,A,.057,1.081,.003,.013,.001,.179,.181,.0006)
for s in sides:
    for z in (.82,1.166,1.222,1.301):screw(A,.112*s,z,.156,.004)
    for z in (.867,1.147):screw(plane(fare,N,Z,s*U),-.114,z,.1265,.004)
# Faceted sloping hood with bright folded corner seams.
face=plane(fare,N,Z,U)
poly(satin,face,[(-.156,1.306),(-.156,1.417),(-.109,1.445),(.127,1.352),(.157,1.319),(.157,1.306)],-.126,.126)
for s in sides:
    tube(polish,[face(d,z,s*.121) for d,z in [(-.154,1.374),(-.154,1.417),(-.109,1.445),(.127,1.352),(.157,1.319),(.157,1.292)]],.0065,10,.009)
F=plane(fare+.009*N+1.3985*Z,U,-.9304*N+.3666*Z,.3666*N+.9304*Z)
pad(polish,F,0,0,.216,.235,.019,-.002,.005,.002)
pad(ink,F,0,0,.201,.219,.012,.002,.012,.004)
pad(lcd,F,0,.037,.168,.072,.004,.011,.015,.001)
glyph(aqua,F,'38 GEARY',0,.05,.0152,.012,.111)
glyph(green,F,'READY',0,.023,.0152,.009,.05)
pad(trim,F,0,-.053,.174,.076,.011,.012,.018,.002)
pad(dark,F,0,-.053,.165,.068,.009,.017,.019,.0007)
for r in (.01,.017,.024):
    tube(white,[F(-.01+r*cos(a),-.052+r*sin(a),.0195) for a in seq(-.813,.813,8)],.0013,7)
disc(white,F,-.008,-.052,.019,.02,.0025,12)
for x,m in [(-.064,green),(.064,amber)]:disc(m,F,x,-.053,.019,.022,.0045,12,.00075)
pad(alum,A,0,1.266,.171,.072,.01,.154,.168,.003)
pad(ink,A,0,1.272,.156,.024,.007,.166,.172,.003)
pad(recess,A,0,1.272,.143,.009,.004,.171,.173,.0005)
glyph(dark,A,'SF TRANSIT',0,1.244,.1685,.009,.084)
finish('Farebox • stainless vault, card reader and note feed')
# Forward enclosure. The grey lower dash houses a pair of heater returns.
front=plane(O,-Y,Z,-X)
pad(slate,front,.011,.867,2.242,.993,.028,-5.631,-5.559,.008)
strip(console,front,-1.128,1.135,1.297,1.392,-5.69,-5.514,.012)
strip(gasket,front,-1.117,1.12,1.288,1.306,-5.637,-5.512,.004)
pad(console,xy,5.628,0,.228,2.274,.057,1.358,1.399,.016)
pad(trim,front,.465,.953,1.212,.64,.013,-5.563,-5.552,.003)
pad(slate,front,.465,.953,1.202,.63,.011,-5.554,-5.549,.002)
for y in (-.107,.229,.597,1.037):
    for z in (.664,1.244):screw(front,y,z,-5.549,.007)
for y in (.117,.446):
    pad(trim,front,y,.516,.304,.149,.009,-5.56,-5.551,.002)
    pad(recess,front,y,.516,.298,.14,.006,-5.552,-5.549,.001)
    for z in seq(.46,.574,7):strip(dark,front,y-.148,y+.148,z-.004,z+.004,-5.55,-5.539,.002)
    strip(ink,front,y-.005,y+.005,.45,.581,-5.549,-5.538,.002)
for s in sides:
    for y in (.209,.658,.992):
        pad(ink,xy,5.639,y*s,.058,.244,.019,1.398,1.402,.001)
        for x in (5.622,5.639,5.656):strip(dark,xy,x-.002,x+.002,y*s-.107,y*s+.107,1.401,1.407,.001)
    # Windshield corner trim follows the rake and the last jamb.
    tube(dark,[(5.604,s*1.096,1.312),(5.618,s*1.098,1.475),(5.582,s*1.092,2.482),(5.538,s*1.069,2.53)],.032,24,.062)
    for z in (1.44,2.43):box(ink,(5.575,s*1.087,z),(.05,.064,.051),.01)
pad(gasket,front,-.018,1.351,.142,.042,.006,-5.515,-5.51,.001)
glyph(white,front,'8614',-.018,1.351,-5.5094,.026,.098)
finish('Cockpit • windshield coaming, demisters and heater cover')


# Pedals, column boot, console side table, switches and transmission selector.
pad(rubber,xy,5.253,.749,.489,.661,.04,platform,platform+.007,.002)
for y in seq(.489,.998,33):shaft(slate,(5.04,y,.688),(5.459,y,.688),.0017,8)
for x,y,w in [(5.228,.571,.067),(5.228,.754,.119)]:
    f=plane((x,y,.787),-Y,(.602,0,.799),(-.799,0,.602))
    box(dark,(x+.032,y,.74),(.06,w*.75,.113),.009)
    pad(trim,f,0,0,w,.174,.013,-.031,-.007,.006)
    pad(ink,f,0,0,w,.17,.012,-.008,.005,.005)
    for k in seq(-.067,.067,10):strip(rubber,f,-w*.42,w*.42,k-.0023,k+.0023,.004,.008,.001)
strip(console,xy,4.521,5.551,1.029,1.161,platform,1.282,.019)
pad(ink,xy,5.141,1.085,.349,.153,.024,1.277,1.295,.005)
pad(slate,xy,5.141,1.085,.33,.14,.016,1.293,1.298,.002)
for j,label in enumerate(('R','N','D')):
    y=1.041+j*.042
    pad(green if label=='N' else dark,xy,5.084,y,.054,.036,.006,1.298,1.313,.003)
    glyph(ink if j==1 else white,plane(O,-Y,X,Z),label,-y,5.084,1.3133,.016)
for x in (5.017,5.146,5.258):
    for y in (1.041,1.083,1.125):
        pad(ink,xy,x,y,.041,.031,.004,1.297,1.318,.002)
        pad(trim,xy,x-.011,y,.003,.022,.001,1.318,1.319,.0003)
for y in (1.051,1.113):
    disc(ink,xy,5.213,y,1.298,1.308,.027)
    disc(trim,xy,5.213,y,1.308,1.33,.021,24,.002)
    pad(white,xy,5.221,y,.017,.002,.0006,1.329,1.331)
disc(ink,xy,4.882,1.075,1.28,1.294,.049)
disc(polish,xy,4.882,1.075,1.294,1.337,.012)
pad(yellow,xy,4.882,1.075,.063,.067,.011,1.33,1.364,.009)
glyph(ink,plane(O,-Y,X,Z),'PARK',-1.075,4.882,1.3642,.01)
hoop(ink,xy,4.649,1.08,1.285,.052,.009)
disc(recess,xy,4.649,1.08,1.281,1.286,.051,40)
finish('Operator • pedal box and driver side switchbank')

# Wraparound instrument hood, deep forward binnacle and lower switch panel.
def hood(y,z,d):
    return (5.375+.204*z-.015*y*y+d,cy+y,1.475+z-.008*y*y)
loft(console,[path2(hood,0,z,d,rr(w,h,[r,r,.032,.032],12)) for d,w,h,z,r in [
    (-.026,.818,.275,.003,.053),(-.022,.849,.298,.003,.062),(-.01,.866,.32,.005,.068),
    (.016,.878,.329,.007,.072),(.047,.877,.333,.008,.082),(.115,.847,.32,.004,.091),
    (.18,.798,.308,.001,.11),(.223,.762,.293,-.005,.118),(.251,.727,.255,-.013,.118),(.261,.685,.196,-.021,.085)]])
# Driver-facing labels use positive local U to screen-right.
H=lambda u,v,d:hood(-u,v,-d)
pad(trim,H,0,.003,.826,.289,[.061,.061,.032,.032],.024,.032,.003,9)
pad(ink,H,0,.003,.812,.276,[.055,.055,.026,.026],.031,.036,.002,8)
pad(dial,H,0,.013,.53,.236,.023,.035,.04,.002)
strip(console,H,-.26,.398,-.255,-.083,-.11,.026,.012)
strip(dark,H,-.255,.389,-.239,-.141,.026,.031,.005)
for j in sides:
    strip(trim,H,j*.336-.061,j*.336+.061,-.102,.105,.035,.041,.003)
    strip(dark,H,j*.336-.058,j*.336+.058,-.10,.103,.04,.044,.002)
    for k in (-1,0,1):
        for q in sides:
            x=j*.336+q*.026;y=.064*k
            pad(gasket,H,x,y,.042,.059,.005,.043,.049,.002)
            pad(slate,H,x,y,.033,.053,.005,.049,.056,.003)
            pad(ink,H,x,y+.004,.032,.04,.005,.055,.063,.002)
            for h in (0,.005):pad(satin,H,x,y-.006+h,.023,.002,.0009,.062,.064,.0004)
            pad(amber if k==1 and q==-1 else trim,H,x,y+.015,.016,.004,.001,.063,.064)
    for q in range(2 if j<0 else 5):
        x=j*(.164+.047*q)
        pad(ink,H,x,-.19,.041,.077,.004,.03,.043,.002)
        if q<3:
            pad(dark,H,x,-.184,.031,.051,.005,.043,.053,.004)
            pad(trim,H,x,-.201,.023,.003,.001,.053,.054)
        else:
            disc(trim,H,x,-.19,.041,.053,.018,20,.002)
            disc(ink,H,x,-.19,.052,.069,.015,20,.002)
            pad(white,H,x,-.182,.002,.011,.0007,.068,.0695)
for i,x in enumerate((-.181,0,.181)):
    r=.088 if i==1 else .069
    y=.017
    disc(gasket,H,x,y,.04,.048,r+.008,64,.003)
    hoop(trim,H,x,y,.049,r+.002,.0035,64,12)
    hoop(polish,H,x,y,.048,r-.003,.0016,64,10)
    disc(dial,H,x,y,.048,.05,r-.006,64)
    end=(24,80,140)[i]
    for q,a in enumerate(seq(radians(220),radians(-40),40)):
        P0=.707 if q%5==0 else .805
        shaft(white if q<35 or i==1 else red,H(x+r*P0*cos(a),y+r*P0*sin(a),.051),H(x+r*.881*cos(a),y+r*.881*sin(a),.051),r*(.012 if q%5==0 else .007),8)
        if q%5==0:
            glyph(white,H,str(round(end*q/40)),x+.58*r*cos(a),y+.58*r*sin(a),.0516,.0085 if i==1 else .0065)
    glyph(white,H,('RPM x100','MPH','PSI')[i],x,y-.018,.052,.0058,.03)
    if i==1:
        pad(lcd,H,0,y-.043,.069,.018,.003,.051,.052,.0004)
        glyph(aqua,H,'184625',0,y-.043,.0524,.009,.047)
    a=radians((164,218,32)[i])
    poly(needle,H,[(x-.003*sin(a)-.011*cos(a),y+.003*cos(a)-.011*sin(a)),(x+.003*sin(a)-.011*cos(a),y-.003*cos(a)-.011*sin(a)),(x+.803*r*cos(a),y+.803*r*sin(a))],.0526,.054)
    disc(satin,H,x,y,.054,.056,.0083,24,.001)
    disc(ink,H,x,y,.056,.057,.006,20)
    disc(clear,H,x,y,.06,.061,r-.004,64)
for x in (-.181,.181):
    pad(lcd,H,x,-.078,.12,.029,.005,.043,.049,.001)
    glyph(aqua,H,'AIR  110' if x>0 else '12:08',x,-.078,.0494,.011,.067)
    for i in range(7):
        pad([green,ink,amber,ink,dark,dark,dark][i],H,x+(i-3)*.018,.108,.014,.011,.002,.042,.044,.0005)
for x in (-.383,-.273,.273,.383):
    for y in (-.109,.116):screw(H,x,y,.042,.004)
finish('Instruments • wraparound binnacle, illuminated dials and switches')

# Steering column, fluted boot, stalks, offset spokes and horn.
wheel=V((5.082,cy,1.655))
axis=V((-.419,0,.908)).normalized()
t=V((axis.z,0,-axis.x))
SW=plane(wheel,-Y,t,axis)
box(console,(5.394,cy,1.051),(.151,.206,.474),.03)
for s in sides:
    pad(trim,xz,5.39,1.072,.132,.216,.021,cy+s*.103-.003,cy+s*.103+.003,.002)
disc(ink,SW,0,0,-.509,-.127,.069,48,.01)
for i in range(6):
    d=-.38+i*.03
    disc(gasket,SW,0,0,d,d+.028,.089-i*.002,36,.008)
disc(dark,SW,0,0,-.227,-.073,.075,40,.008)
disc(satin,SW,0,0,-.1,-.081,.077,40,.004)
disc(ink,SW,0,0,-.093,-.084,.061,36,.006)
for s in sides:
    shaft(ink,SW(s*.061,0,-.137),SW(.207*s,-.018,-.099),.008,16)
    shaft(dark,SW(.176*s,-.014,-.109),SW(.236*s,-.022,-.093),.017,22,.003)
    for q in range(3):shaft(trim,SW((.211+.006*q)*s,-.02,-.1+.0016*q),SW((.213+.006*q)*s,-.02,-.0994+.0016*q),.0175,16)
hoop(ink,SW,0,0,0,.208,.0176,112,24)
hoop(console,SW,0,0,-.001,.191,.00145,116,8)
for s in sides:
    for low in (True,False):
        theta=(radians(-54) if low else radians(14))
        rows=[]
        for r,d,w,h in [(.051,-.087,.055,.03),(.082,-.076,.049,.035),(.116,-.052,.036,.031),(.162,-.023,.027,.025),(.195,-.003,.033,.026),(.207,0,.037,.023)]:
            rows.append([SW(s*(r*cos(theta)-k*sin(theta)),r*sin(theta)+k*cos(theta),d+j) for k,j in rr(w,h,.009,5)])
        loft(console,rows)
    pad(ink,SW,.125*s,.028,.045,.039,.009,-.056,-.024,.004)
    for j in (-1,1):pad(trim,SW,.125*s+j*.009,.027,.013,.022,.003,-.026,-.022,.001)
pad(ink,SW,0,0,.178,.121,.043,-.12,-.067,.014,10)
pad(console,SW,0,0,.165,.109,.039,-.076,-.056,.009,10)
pad(trim,SW,0,.008,.073,.039,.017,-.056,-.053,.001)
pad(dark,SW,0,.008,.068,.034,.016,-.053,-.051,.0008)
glyph(alum,SW,'SF',0,.008,-.0505,.018,.037)
finish('Steering • stitched rim, column, stalks and horn')
print('Driver instruments ready',flush=True)

def portable_glb(file):
    """Complete the static GLB's vertex streams without touching the authoring meshes.

    A few cast-iron fasteners share a normal-mapped wheel material but have
    no UVs. Generate a 90 mm grain projection for these six primitives only.
    Store explicit orthonormal tangent frames for every normal-mapped surface.
    """
    import json,struct
    with file.open('rb') as f:
        magic,v,size,n,tag=struct.unpack('<4sIII4s',f.read(20))
        assert magic==b'glTF' and tag==b'JSON' and v==2 and file.stat().st_size==size
        d=json.loads(f.read(n))
        length,typ=struct.unpack('<I4s',f.read(8))
        raw=f.read(length)
    assert typ==b'BIN\0' and not any(k in d for k in ('animations','skins'))
    acc=d['accessors'];buf=d['bufferViews']
    extras={}
    def read(i):
        a=acc[i];b=buf[a['bufferView']]
        assert 'byteStride' not in b
        count={'VEC2':2,'VEC3':3,'SCALAR':1}[a['type']]
        dt={5126:'<f4',5125:'<u4',5123:'<u2',5121:'<u1'}[a['componentType']]
        return np.frombuffer(raw,dtype=dt,count=a['count']*count,offset=b.get('byteOffset',0)+a.get('byteOffset',0)).reshape(-1,count)
    def add(x):
        assert np.isfinite(x).all()
        data=x.astype('<f4').tobytes()
        extras[len(buf)]=data
        acc.append(dict(bufferView=len(buf),componentType=5126,type='VEC%d'%x.shape[1],count=len(x)))
        buf.append(dict(buffer=0,byteLength=len(data),target=34962))
        return len(acc)-1
    def unit(q):return q/np.maximum(np.linalg.norm(q,axis=1,keepdims=True),1e-24)
    primitives=[p for m in d['meshes'] for p in m['primitives']]
    nuv=nt=0
    for p in primitives:
        a=p['attributes']
        m=d['materials'][p['material']]
        if 'normalTexture' not in m:
            if 'Texture' not in json.dumps(m):a.pop('TEXCOORD_0',None)
            continue
        pos=read(a['POSITION']).astype(float);n=unit(read(a['NORMAL']).astype(float))
        if 'TEXCOORD_0' not in a:
            uv=np.column_stack((pos[:,0]+.31*pos[:,2],-pos[:,1]+.59*pos[:,2]))/.09
            a['TEXCOORD_0']=add(uv)
            nuv+=1
        else:uv=read(a['TEXCOORD_0']).astype(float)
        ind=read(p['indices']).reshape(-1,3)
        i,j,k=ind.T
        u=uv[j]-uv[i];v=uv[k]-uv[i]
        e=pos[j]-pos[i];f=pos[k]-pos[i]
        det=u[:,0]*v[:,1]-v[:,0]*u[:,1]
        weight=(np.sign(det)*np.linalg.norm(np.cross(e,f),axis=1))[:,None]
        def accumulate(direction):
            result=np.zeros_like(pos)
            for idx in (i,j,k):np.add.at(result,idx,direction)
            return result
        t=accumulate(weight*unit(e*v[:,1,None]-f*u[:,1,None]))
        b=accumulate(weight*unit(f*u[:,0,None]-e*v[:,0,None]))
        t-=n*(t*n).sum(1)[:,None]
        missing=np.linalg.norm(t,axis=1)<1.e-16
        if missing.any():
            q=n[missing]
            t[missing]=np.cross(q,np.eye(3)[np.argmin(np.abs(q),axis=1)])
        t=unit(t)
        sign=np.where((np.cross(n,t)*b).sum(1)<0,-1.,1.)
        a['TANGENT']=add(np.column_stack((t,sign)))
        nt+=1
    # Compact only the accessors made obsolete by dropping unused UV layers.
    idx=sorted({n for p in primitives for n in [*p['attributes'].values(),p['indices']]})
    conv={i:j for j,i in enumerate(idx)}
    for p in primitives:
        p['indices']=conv[p['indices']]
        p['attributes']={k:conv[n] for k,n in p['attributes'].items()}
    d['accessors']=[acc[i] for i in idx]
    users=d['accessors']+d['images']
    used=sorted({a['bufferView'] for a in users})
    conv={i:j for j,i in enumerate(used)}
    for a in users:a['bufferView']=conv[a['bufferView']]
    output=bytearray()
    for i in used:
        b=buf[i];start=b.get('byteOffset',0)
        b['byteOffset']=len(output)
        output.extend(extras[i] if i in extras else raw[start:start+b['byteLength']])
        output.extend(b'\0'*(-len(output)%4))
    d['bufferViews']=[buf[i] for i in used]
    d['buffers'][0]['byteLength']=len(output)
    head=json.dumps(d,separators=(',',':'),ensure_ascii=False).encode()
    head+=b' '*(-len(head)%4)
    with file.open('wb') as f:
        f.write(struct.pack('<4sIII4s',magic,2,28+len(output)+len(head),len(head),tag))
        f.write(head);f.write(struct.pack('<I4s',len(output),typ));f.write(output)
    print('Added UVs for',nuv,'primitives and tangent frames for',nt,flush=True)

def view(cabin=False):
    bpy.context.view_layer.update()
    for o in S.objects:o.select_set(False)
    bpy.context.view_layer.objects.active=None
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type!='VIEW_3D':continue
            v=area.spaces.active;v.overlay.show_overlays=False;v.clip_start=.01
            v.shading.type='SOLID';v.shading.color_type='MATERIAL'
            v.shading.show_cavity=True;v.shading.cavity_type='WORLD'
            v.lens=14.5 if cabin else 55
            reg=v.region_3d
            reg.view_perspective='PERSP'
            reg.view_rotation=(V((1,0,-.04)) if cabin else V((-14.2,19,-5.32))).to_track_quat('-Z','Y')
            reg.view_location=(1.255,0,1.609) if cabin else (.36,-.12,1.552)
            reg.view_distance=.194 if cabin else 11.6
    if not draft:bpy.ops.file.pack_all()
    for lib in list(bpy.data.libraries):
        print(lib,lib.users,len(lib.users_id))
        assert not lib.users_id
        bpy.data.libraries.remove(lib)
    assert all(o.type=='MESH' for o in S.objects)
    assert all(i.packed_file for i in bpy.data.images if i.source=='FILE')
    print(S.name,len(S.objects),'objects',sum(len(o.data.loop_triangles) for o in S.objects),'triangles',flush=True)
def append(name,source):
    with bpy.data.libraries.load(str(source),link=False) as (f,t):
        assert name in f.collections
        t.collections=[name]
    return t.collections[0]
for font in list(bpy.data.fonts):bpy.data.fonts.remove(font,do_unlink=True)
S.name='8614 • Cabin'
view(True)
if not draft:
    bpy.ops.wm.save_as_mainfile(filepath=str(D/'interior.blend'),compress=True,check_existing=False,relative_remap=False)
S.name='8614 • 38 Geary'
E=append('Exterior',D/'exterior.blend')
W=append('Wheel',D/'wheel_unit.blend')
S.collection.children.unlink(C)
S.collection.children.link(E)
W.name='Wheels'
S.collection.children.link(W)
S.collection.children.link(C)
bpy.data.orphans_purge(do_recursive=True)
# Preserve all original wheel mesh datablocks, including the tread grain UVs.
unit=list(W.objects)
for p in unit:
    assert p.type=='MESH' and not p.parent
    label=p.name
    for i,(station,x,y) in enumerate([('Front',XF,1.101),('Rear outer',XR,1.102),('Rear inner',XR,.764)]):
        for s in (1,-1):
            o=p if i==0 and s==1 else p.copy()
            if o!=p:W.objects.link(o)
            o.name=station+(' L' if s==1 else ' R')+' • '+label
            o.location=(x,s*y,.502);o.scale=(1,s,1)
assert set(bpy.data.collections)=={E,W,C}
view()
if draft:
    bpy.ops.wm.save_as_mainfile(filepath=str(P/'draft.blend'),compress=False,check_existing=False)
else:
    bpy.ops.wm.save_as_mainfile(filepath=str(D/'car.blend'),compress=True,check_existing=False,relative_remap=False)
    print('Exporting self-contained glTF',flush=True)
    assert bpy.ops.export_scene.gltf(filepath=str(P/'vehicle.glb'),check_existing=False,export_format='GLB',use_active_scene=True,export_yup=True,export_hierarchy_full_collections=True,export_materials='EXPORT',export_texcoords=True,export_normals=True,export_cameras=False,export_lights=False,export_animations=False,export_morph=False,export_skins=False,export_extras=False)=={'FINISHED'}
    portable_glb(P/'vehicle.glb')
    (P/'vehicle.glb').replace(D/'car.glb')
