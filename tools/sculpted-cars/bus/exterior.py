"""Exterior of the silver and white 40-foot city coach. Run in Blender 4.2."""
from pathlib import Path
import math
from math import sqrt, cos, sin, atan2, pi, radians, copysign
import sys, time, bpy, bmesh, numpy as np
from mathutils import Vector
from mathutils.geometry import delaunay_2d_cdt

if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
ROOT = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
ROOT.mkdir(parents=True, exist_ok=True)
OUT = ROOT/'exterior_work'
OUT.mkdir(exist_ok=True)
start = time.time()
def log(*s):
    print(f'[coach {time.time()-start:6.2f}]', *s, flush=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system = 'METRIC'
scene.unit_settings.scale_length = 1.0
scene.unit_settings.length_unit = 'METERS'
scene.render.engine = 'CYCLES'
cp = bpy.context.preferences.addons['cycles'].preferences
cp.compute_device_type = 'OPTIX'
cp.refresh_devices()
for d in cp.devices:
    d.use = (d.type=='OPTIX')
scene.cycles.device = 'GPU'
scene.cycles.samples = 128
scene.cycles.use_denoising = True
scene.cycles.transparent_max_bounces = 18
scene.cycles.max_bounces = 10
scene.cycles.diffuse_bounces = 4
scene.render.resolution_percentage=100
scene.render.resolution_x=2048
scene.render.resolution_y=1152
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.world=bpy.data.worlds.new('World')
scene.world.use_nodes = True
scene.world.node_tree.nodes['Background'].inputs[0].default_value=(.55,.575,.61,1)
scene.world.node_tree.nodes['Background'].inputs[1].default_value=.7
coll = bpy.data.collections.new('Exterior')
scene.collection.children.link(coll)
# Length includes the stowed carrier. Centre of the two axle stations is
# slightly forward of the mid-length plane.
XF, XR = 3.757, -3.457
ZA = .502
Y = 1.2745
ROOF = 2.985
SILL, HEAD = 1.339, 2.602
HIPS = .577
DOORS = [(-2.635,-1.413),(4.45,5.658)]
FWD, AFT = 5.675, -5.804
V = Vector
def mix(a,b,t): return a+t*(b-a)
def sat(t): return min(max(t,0.),1.)
def ease(t):
    x=sat(t)
    return x*x*(3.-2*x)
def ramp(x,a,b):return sat((x-a)/(b-a))
def seq(a,b,n):return [mix(a,b,i/n) for i in range(n+1)]
def lin(x,keys):
    if x<=keys[0][0]:return keys[0][1]
    for (a,b),(c,d) in zip(keys,keys[1:]):
        if x<c:return mix(b,d,(x-a)/(c-a))
    return keys[-1][1]
def herm(x,keys):
    if x<=keys[0][0]:return keys[0][1]
    for (a,b,j),(c,d,k) in zip(keys,keys[1:]):
        if x<c:
            u=(x-a)/(c-a)
            return mix(b,d,ease(u))+(c-a)*u*(1-u)*((1-u)*j-u*k)
    return keys[-1][1]
def sgn(x):return 1 if x>=0 else -1
def sq(x):return x*x
def rgb(h):
    if not isinstance(h,str):return tuple(h)
    h=h.lstrip('#')
    s=[int(h[i:i+2],16)/255 for i in (0,2,4)]
    return tuple(x/12.92 if x<=.04045 else ((x+.055)/1.055)**2.4 for x in s)
def mat(name,shade,m=0,r=.35,coat=0,alpha=1,em=None,power=0,spec=.42,bump=None):
    c=rgb(shade)
    M=bpy.data.materials.new(name)
    M.use_nodes=True
    M.diffuse_color=(*c,alpha)
    M.roughness=r
    M.metallic=m
    n=M.node_tree.nodes; links=M.node_tree.links
    p=n.get('Principled BSDF')
    for key,val in [('Base Color',(*c,1)),('Metallic',m),('Roughness',r),('Coat Weight',coat),('Coat Roughness',max(.06,r*.55)),('Alpha',alpha),('Specular IOR Level',spec)]:
        p.inputs[key].default_value=val
    if em:
        p.inputs['Emission Color'].default_value=(*rgb(em),1)
        p.inputs['Emission Strength'].default_value=power
    if alpha<1:
        M.surface_render_method='BLENDED'
        M.use_transparency_overlap=True
    if bump is not None:
        freq,amp,depth=bump
        tc=n.new('ShaderNodeTexCoord'); tc.location=(-900,-420)
        ns=n.new('ShaderNodeTexNoise');ns.location=(-650,-420)
        ns.inputs['Scale'].default_value=freq
        ns.inputs['Detail'].default_value=1.65
        ns.inputs['Roughness'].default_value=.62
        b=n.new('ShaderNodeBump');b.location=(-345,-440)
        b.inputs['Strength'].default_value=amp
        b.inputs['Distance'].default_value=depth
        links.new(tc.outputs['Object'],ns.inputs['Vector'])
        links.new(ns.outputs['Fac'],b.inputs['Height'])
        links.new(b.outputs['Normal'],p.inputs['Normal'])
    return M
white=mat('White • pearl topcoat','e6e8ee',.135,.28,.30)
silver=mat('Bright aluminium • fine metallic','babcc3',.525,.371,.215,bump=(635,.6,.00038))
stripe=mat('Ribbon • signal crimson','a30029',.175,.305,.135,spec=.275)
seam=mat('Panel gap • warm grey','55575d',.28,.45)
mid=mat('Formed aluminium edges','93969a',.60,.325,.18)
al=mat('Clear anodised extrusion','b9bbc0',.77,.275,.18)
bright=mat('Polished reflector','e0e0df',.86,.15,.38)
nickel=mat('Plated fastener','c9c8c5',.86,.245)
steel=mat('Graphite steel','48484a',.72,.29)
darkmetal=mat('Satin black enamel','222225',.49,.295,.15)
black=mat('Black window enamel','151519',.16,.265,.16)
ink=mat('Fleet vinyl • process black','0c0c10',.04,.33,.12)
frit=mat('Ceramic frit','101114',.17,.22,.16)
rubber=mat('Moulded seals','17171a',.01,.485,spec=.26)
hard=mat('Anthracite mouldings','2c2b2e',.12,.38,.1,bump=(710,.15,.00016))
apron=mat('Graphite service skirts','303033',.26,.38,.11,bump=(510,.14,.00015))
bumpmat=mat('Textured impact skin','2b2a2e',.11,.445,.05,bump=(620,.285,.00021))
well=mat('Arch liner • EPDM','161618',.02,.69,spec=.19)
depth=mat('Deep apertures','060607',.02,.65,spec=.085)
frame=mat('Black anodised channel','212124',.42,.33,.07)
mirror=mat('Exterior mirror glass','ced9dc',.97,.065,.31)
glass=mat('Smoke • passenger glazing','11161a',.105,.117,.21,.692,spec=.48)
windscreen=mat('Pale green • laminated glazing','142023',.105,.089,.22,.365,spec=.54)
doorglass=mat('Smoke • door glazing','11191c',.1,.10,.19,.46,spec=.51)
cabglass=mat('Smoke • operator glazing','141c1d',.12,.1,.22,.41,spec=.51)
covermat=mat('Optical polycarbonate','808c93',.15,.08,.14,.073)
signcover=mat('Smoked destination lens','131414',.11,.218,.1,.135,spec=.19)
signbase=mat('Destination board • black','0d0d0e',.02,.42,spec=.116)
signoff=mat('Matrix • dormant pixels','262625',.105,.45,spec=.14)
signlit=mat('Matrix • amber lens','ff9200',.12,.245,.085,1,'ff7900',.855,spec=.265)
signcore=mat('Matrix • energised pixels','ffbc09',.05,.195,.12,1,'ff9f02',2.24,spec=.29)
safety=mat('Safety yellow • powder coat','ffc300',.16,.28,.22,1,'ffc20c',.34)
amb=mat('Amber • cast acrylic','a43900',.31,.21,.26,1,'ff6000',.052,spec=.26)
ambref=mat('Amber • prismatic reflector','ff9600',.31,.185,.16,1,'ff9800',.59,spec=.29)
amblit=mat('Amber • filament','ffd72a',.115,.16,.12,1,'ffc200',4.65,spec=.32)
red=mat('Tail lamp • ruby','6c0009',.24,.195,.46,1,'b50004',.056)
redref=mat('Red • moulded prisms','ae0007',.17,.205,.24,1,'e80000',.25)
redlit=mat('Ruby • emitter','ff5041',.04,.16,.3,1,'ff0700',8.0)
lamp=mat('Headlamp • silver flutes','a5a6ac',.58,.215,.26)
bulb=mat('Headlamp • pearl centre','efefed',.17,.18,.14,1,'fff7eb',1.32)
dim=mat('Headlamp • dark reflector','59595e',.6,.235,.19)
lensred=mat('Red translucent resin','cf0003',.12,.112,.35,.25)
lensamb=mat('Amber translucent resin','ff8300',.14,.115,.215,.21,spec=.32)
# Keep the aluminium fleck visible in both the master and the glTF.
# The tile is built in scene units, using a periodic distribution of
# small platelets and a second, slightly coarser band of grain.
def flake_map():
    n=512
    rng=np.random.default_rng(8614)
    def field():
        return rng.standard_normal((n,n)).astype(np.float32)
    fleck=field();grain=field()
    grain=sum(np.roll(grain,(i,j),(0,1)) for i in range(-1,2) for j in range(-1,2))/3
    values=np.clip(8.5*fleck+2.7*grain,-30,33)
    spec=field()
    values[spec>2.16]+=14
    values[spec<-2.08]-=11
    pix=np.ones((n,n,4),dtype=np.float32)
    pix[:,:,:3]=np.clip((np.array([185.5,187.5,194],dtype=np.float32)+values[:,:,None])/255.,0,1)
    image=bpy.data.images.new('Silver metallic • flake',width=n,height=n,alpha=False,float_buffer=False)
    image.colorspace_settings.name='sRGB'
    image.pixels.foreach_set(pix.ravel())
    image.update()
    image.file_format='PNG'
    image.filepath_raw='//Coach metallic.png'
    image.pack()
    nt=silver.node_tree
    tex=nt.nodes.new('ShaderNodeTexImage')
    tex.image=image;tex.location=(-600,230);tex.interpolation='Linear';tex.extension='REPEAT'
    nt.links.new(tex.outputs['Color'],nt.nodes['Principled BSDF'].inputs['Base Color'])
flake_map()
def silver_uv(mesh):
    uv=mesh.uv_layers.new(name='Metallic flake')
    values=np.zeros((len(mesh.loops),2),dtype=np.float32)
    indices=np.empty(len(mesh.loops),dtype=np.int32)
    mesh.loops.foreach_get('vertex_index',indices)
    verts=np.empty(3*len(mesh.vertices),dtype=np.float32)
    mesh.vertices.foreach_get('co',verts)
    faces=np.empty(3*len(mesh.polygons),dtype=np.float32)
    mesh.polygons.foreach_get('normal',faces)
    axes=np.argmax(np.abs(faces.reshape(-1,3)),axis=1)
    counts=np.empty(len(mesh.polygons),dtype=np.int32)
    mesh.polygons.foreach_get('loop_total',counts)
    loop_axes=np.repeat(axes,counts)
    coords=verts.reshape((-1,3))[indices]
    for k,(i,j) in enumerate(((1,2),(0,2),(0,1))):
        pick=loop_axes==k
        values[pick,0]=coords[pick,i]/.963
        values[pick,1]=coords[pick,j]/.963
    uv.data.foreach_set('uv',values.ravel())
log('materials')
# Build direct, grouped meshes. Geometry shares a common world origin,
# with each assembly kept independently editable.
buffers={}
group='Coach'
def part(name):
    global group
    group=name
def geo(label,M,verts,faces,closed=True,flip=False,sharp=38):
    if not verts or not faces:return
    key=group+' | '+label
    if key not in buffers:
        buffers[key]=[[],[],[],[],closed,sharp]
    vs,fs,mats,mi,cl,sh=buffers[key]
    assert cl==closed,(key,closed,cl)
    if M not in mats:mats.append(M)
    slot=mats.index(M)
    off=len(vs)
    vs.extend(verts)
    fs.extend(tuple(i+off for i in (reversed(f) if flip else f)) for f in faces)
    mi.extend([slot]*len(faces))
def form_envelope(key,vs):
    # A restrained tumblehome starting at the top of the skirts. The
    # upper front cap and glass lean back a little more than the waist.
    arr=np.asarray(vs,dtype=np.float64)
    if key.startswith('Climate pack'):return arr
    x,y,z = arr.T
    fall=np.maximum(0,z-.577)*.0206
    if key.startswith('Mirror'):
        # Retain the size of the mirror head while the arm spans the rake.
        if key.split(' | ')[-1] in ('Mirror shell','Gasket','Reflective element','Casing seam','Head swivel'):
            fall=0.
        else:fall=np.clip((1.428-np.abs(y))/.12,0,1)*.041
    y*=(1.-fall)
    # Raked upper front with a rolled-over roof brow.
    def blend(a):
        t=np.minimum(1.,np.maximum(0.,a))
        return t*t*(3-2*t)
    a=np.clip((z-1.348)/1.578,0,1)
    if key.startswith('Mirror'):
        x-=.043
    else:
        x-=blend((x-5.25)/.43)*(.048*a+.057*blend((z-2.82)/.164))
    return arr
def flush():
    log('assembling',len(buffers),'parts')
    for key,(vs,fs,mats,mi,closed,sharp) in list(buffers.items()):
        mesh=bpy.data.meshes.new(key)
        vs=form_envelope(key,vs)
        mesh.from_pydata(vs.tolist(),[],fs)
        for m in mats: mesh.materials.append(m)
        if len(mats)>1: mesh.polygons.foreach_set('material_index',np.array(mi,dtype=np.int32))
        lettering=key.endswith('8614') or key.endswith('SF TRANSIT')
        if closed or lettering:
            bm=bmesh.new()
            bm.from_mesh(mesh)
            if lettering:
                bmesh.ops.triangulate(bm,faces=list(bm.faces))
                def collapsed(f):
                    a,b,c=[np.array(k.co,dtype=np.float64) for k in f.verts]
                    return np.linalg.norm(np.cross(b-a,c-a))<1.e-12
                bmesh.ops.delete(bm,geom=[f for f in bm.faces if collapsed(f)],context='FACES')
            if closed:
                bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
            bm.to_mesh(mesh);bm.free()
        mesh.update()
        mesh.shade_smooth()
        mesh.set_sharp_from_angle(angle=radians(sharp))
        # Flat caps prevent broad triangles inheriting normals from the
        # narrow rolled edge, particularly on the long access covers.
        for face in mesh.polygons:
            if face.loop_total>4:face.use_smooth=False
        if silver in mats:silver_uv(mesh)
        ob=bpy.data.objects.new(key,mesh);coll.objects.link(ob)
        del buffers[key]
def ringfaces(n,k,wrap=True,close=False,caps=False):
    fs=[]
    for j in range(k if close else k-1):
        a=j*n;b=((j+1)%k)*n
        for i in range(n if wrap else n-1):
            i1=(i+1)%n
            fs.append((a+i,a+i1,b+i1,b+i))
    if caps:
        fs.extend([tuple(range(n-1,-1,-1)),tuple(range((k-1)*n,k*n))])
    return fs
def loft(name,M,rings,loop=False,cap=False,wrap=True,flip=False,sharp=38):
    n=len(rings[0]);k=len(rings)
    assert min(map(len,rings))==n==max(map(len,rings)), name
    geo(name,M,[v for ring in rings for v in ring],ringfaces(n,k,wrap,loop,cap),(loop and wrap) or cap,flip,sharp)
def plain(u,v,t):return (u,v,t)
def side(s):return lambda x,z,t:(x,s*(Y+t),z)
def plane(origin,U,W,N):
    x,y,z=origin;a,b,c=U;d,e,f=W;g,h,i=N
    return lambda u,v,t:(x+a*u+d*v+g*t,y+b*u+e*v+h*t,z+c*u+f*v+i*t)
def rr(u,v,w,h,r,n=6,nu=1,nv=1):
    a,b=w/2,h/2
    rrads=r if isinstance(r,(tuple,list)) else (r,)*4
    out=[]
    # Begin by the lower right, then travel anti-clockwise.
    for j,(sx,sy) in enumerate(((1,-1),(1,1),(-1,1),(-1,-1))):
        rd=max(.000001,min(a-.0000001,b-.0000001,rrads[j]))
        cx=u+sx*(a-rd);cy=v+sy*(b-rd)
        for i in range(n+1):
            t=(j-1+i/n)*pi/2
            p=(cx+rd*cos(t),cy+rd*sin(t))
            if i==0 and out:
                l=out[-1];nt=nu if j%2==0 else nv
                for k in range(1,nt):out.append((mix(l[0],p[0],k/nt),mix(l[1],p[1],k/nt)))
            out.append(p)
    l=out[-1];p=out[0]
    for k in range(1,nu):out.append((mix(l[0],p[0],k/nu),mix(l[1],p[1],k/nu)))
    return out
def ell(u,v,a,b,n=48,rot=0):
    return [(u+a*cos(2*pi*i/n+rot),v+b*sin(2*pi*i/n+rot)) for i in range(n)]
def proj(F,ps,d):return [F(u,v,d) for u,v in ps]
def area(ps):
    return .5*sum(a*d-b*c for (a,b),(c,d) in zip(ps,ps[1:]+ps[:1]))
def poly(name,M,F,ps,back,front):
    loft(name,M,[proj(F,ps,back),proj(F,ps,front)],cap=True)
def film(name,M,F,ps,d=0,reverse=False):
    pts=proj(F,ps,d)
    geo(name,M,pts,[tuple(range(len(pts)))],False,(area(ps)<0)^reverse)
def ring(name,M,F,outer,inner,back,front):
    loft(name,M,[proj(F,outer,back),proj(F,outer,front),proj(F,inner,front),proj(F,inner,back)],loop=True)
def bevel_ends(back,front,b,n=3,both=True):
    if b<=0:return [(0,back),(0,front)]
    b=min(b,(front-back)*.465)
    p=[(b*(1-sin(t)),back+b*(1-cos(t))) for t in seq(0,pi/2,n)] if both else [(0,back)]
    return p+[(b*(1-cos(t)),front-b*(1-sin(t))) for t in seq(0,pi/2,n)]
def pad(name,M,F,u,v,w,h,rad,back,front,b=.0,n=5,nu=1,nv=1):
    b=min(b,.47*min(w,h),rad*.97)
    rings=[proj(F,rr(u,v,w-2*i,h-2*i,rad-i,n,nu,nv),z) for i,z in bevel_ends(back,front,b)]
    if nu==1 and nv==1:
        loft(name,M,rings,cap=True)
    else:
        # Centre fans avoid long skinny ears on curved caps with straight milling marks.
        k=len(rings);m=len(rings[0]);b0=k*m
        vs=[p for row in rings for p in row]+[F(u,v,back),F(u,v,front)]
        fs=ringfaces(m,k)
        for j in range(m):
            j1=(j+1)%m;idx=(k-1)*m
            fs.extend([(b0,j1,j),(b0+1,idx+j,idx+j1)])
        geo(name,M,vs,fs)
def band(name,M,F,u,v,w,h,rad,width,back,front,b=0,n=6,nu=1,nv=1):
    def rim(off,z):
        return proj(F,rr(u,v,w-2*off,h-2*off,max(rad-off,.00006),n,nu,nv),z)
    b=min(b,width*.48)
    edge=bevel_ends(back,front,b)
    loft(name,M,[rim(i,z) for i,z in edge]+[rim(width-i,z) for i,z in reversed(edge)],loop=True)
def box(name,M,c,d,b=0,n=4):
    x,y,z=c;w,h,l=d
    if b>0:
        # Three-axis rolled edges with deliberately planar major faces.
        rad=min(b,.495*min(w,h,l))
        pad(name,M,plain,x,y,w,h,rad,z-l/2,z+l/2,rad*.998,n)
    else:
        poly(name,M,plain,[(x-w/2,y-h/2),(x+w/2,y-h/2),(x+w/2,y+h/2),(x-w/2,y+h/2)],z-l/2,z+l/2)
def disk(name,M,F,u,v,r,bk,fr,n=28,b=0,ratio=1,rot=0):
    loft(name,M,[proj(F,ell(u,v,r-o,(r-o)*ratio,n,rot),k) for o,k in bevel_ends(bk,fr,b,2)],cap=True)
def trim(name,M,F,u,v,a,b,prof,n=48):
    loft(name,M,[proj(F,ell(u,v,a+dr,b+dr,n),t) for dr,t in prof],loop=True)
def path_smooth(points,r=.03,n=6,closed=False):
    p=list(map(V,points));out=[]
    for j,q in enumerate(p):
        if not closed and (not j or j==len(p)-1):out.append(q);continue
        a=p[j-1]-q;b=p[(j+1)%len(p)]-q
        radius=r[j] if isinstance(r,(tuple,list)) else r
        l=min(radius,a.length*.495,b.length*.495)
        if l<.000001:out.append(q);continue
        a=a.normalized()*l;b=b.normalized()*l
        out.extend(q+sq(1-t)*a+sq(t)*b for t in seq(0,1,n))
    return out
def tube(name,M,points,r,n=12,closed=False,bend=0,sidevec=None):
    p=path_smooth(points,bend,8,closed) if bend else list(map(V,points))
    rings=[];k=len(p);U=V(sidevec) if sidevec else None
    for i,q in enumerate(p):
        if not closed and i==0:D=p[1]-q
        elif not closed and i==k-1:D=q-p[i-1]
        else:D=(q-p[i-1]).normalized()+(p[(i+1)%k]-q).normalized()
        if D.length<1.e-9:raise ValueError((name,'zero-vector',i,q))
        D.normalize()
        if U is None or abs(D.dot(U))>.9999:U=D.orthogonal().normalized()
        U=(U-D*U.dot(D)).normalized()
        W=D.cross(U)
        rad=r[i] if isinstance(r,(tuple,list)) else r
        rings.append([tuple(q+rad*(cos(t)*U+sin(t)*W)) for t in seq(0,2*pi,n)[:-1]])
    loft(name,M,rings,loop=closed,cap=not closed)
def rod(name,M,a,b,r,n=16):
    tube(name,M,[a,b],r,n)
def stud(name,M,F,u,v,d,r=.009):
    disk(name,steel,F,u,v,r*1.15,d-.0008,d+.0012,12)
    disk(name,M,F,u,v,r,d+.0008,d+.0042,12,.0013)
    disk(name,darkmetal,F,u,v,r*.34,d+.0041,d+.00445,6)
def grid(name,M,points,reverse=False,thick=None,sharp=38):
    k,n=len(points),len(points[0])
    vs=[v for row in points for v in row]
    fs=ringfaces(n,k,False)
    if thick is not None:
        off=len(vs);vs.extend(v for row in thick for v in row)
        fs.extend([tuple(j+off for j in reversed(face)) for face in fs])
        loop=list(range(n-1))+list(range(n-1,n*k-n,n))+list(range(n*k-1,n*k-n,-1))+list(range(n*k-n,0,-n))
        for a,b in zip(loop,loop[1:]+loop[:1]):fs.append((a,b,b+off,a+off))
    geo(name,M,vs,fs,thick is not None,reverse,sharp)
def patch(name,M,F,ur,vr,df,back=None,reverse=False):
    def surf(d):
        return [[F(u,v,d(u,v) if callable(d) else d) for u in ur] for v in vr]
    grid(name,M,surf(df),reverse,surf(back) if back!=None else None)
def strip(name,M,F,xs,lower,upper,fr,bk=None,reverse=False,steps=1):
    def surf(t):
        return [[F(x,mix(lower(x) if callable(lower) else lower,upper(x) if callable(upper) else upper,v),t) for x in xs] for v in seq(0,1,steps)]
    grid(name,M,surf(fr),reverse,surf(bk) if bk!=None else None)
def outline(ps,du,dv=None,center=None):
    a,b=zip(*ps)
    cx,cy=center or ((min(a)+max(a))*.5,(min(b)+max(b))*.5)
    u=1-2*du/(max(a)-min(a));v=1-2*(du if dv==None else dv)/(max(b)-min(b))
    return [(cx+(x-cx)*u,cy+(y-cy)*v) for x,y in ps]
def curved_fill(name,M,F,ps,d=0,reverse=False,steps=12,center=None):
    # A convex, gently curved lens with concentric tessellation.
    u,v=center or np.mean(ps,axis=0)
    rings=[[(F(mix(u,x,t),mix(v,y,t),d)) for x,y in ps] for t in seq(0,1,steps)[1:]]
    n=len(ps)
    vs=[p for row in rings for p in row]+[F(u,v,d)]
    fs=ringfaces(n,steps)
    fs.extend(((i+1)%n,i,len(vs)-1) for i in range(n))
    geo(name,M,vs,fs,False,reverse^(area(ps)>0))
def trace(name,M,F,ps,d,r,n=10,closed=False):
    tube(name,M,proj(F,ps,d),r,n,closed)
def fleet_number(name,M,F,u,v,w,h,d):
    # Condensed, footless figures drawn directly from the nose marking.
    # Widths and counters are independent of the italic operator logotype.
    def shape(knots):
        result=[knots[0]]
        for segment in knots[1:]:
            if len(segment)==2:result.append(segment)
            else:
                x0,y0=result[-1];x1,y1,x2,y2,x3,y3=segment
                for t in seq(0,1,17)[1:]:
                    result.append((x0*(1-t)**3+3*x1*t*(1-t)**2+3*x2*t*t*(1-t)+x3*t**3,y0*(1-t)**3+3*y1*t*(1-t)**2+3*y2*t*t*(1-t)+y3*t**3))
        if result[0]==result[-1]:result.pop()
        return result
    outlines=[
        [shape([(16.1,55),(6,55,.7,48.6,.7,40.9),(.7,35.3,3,31.2,7.1,29.2),(2.1,27.1,0,22.6,0,16.3),(0,6.4,6.1,0,16.1,0),(26.1,0,32.2,6.4,32.2,16.3),(32.2,22.5,29.8,27.1,25.1,29.2),(29.3,31.1,31.4,35,31.4,40.9),(31.4,49.3,25.6,55,16.1,55)]),ell(16.1,40.3,6.1,7.14,42),ell(16.1,16.57,6.98,8.64,44)],
        [shape([(66.9,41.6),(64.81,50.5,60.3,55,52.6,55),(41.1,55,35.72,44.9,35.72,26.3),(35.72,8.1,41.9,0,52.4,0),(62.6,0,68.1,7.4,68.1,18.7),(68.1,29.3,62.67,35.9,54.46,35.9),(50.4,35.9,47.7,34.1,45.19,31.3),(45.3,42.1,48.3,47.2,52.45,47.2),(55.9,47.2,57.1,44.92,58.1,40.6)]),ell(52.2,18.06,6.75,9.81,46)],
        [[(71.8,36.65),(82.3,44.63),(82.3,.9),(92.1,.9),(92.1,54.1),(84.5,54.1),(71.8,45.05)]],
        [[(116.4,.9),(125.7,.9),(125.7,11.79),(132.1,11.79),(132.1,20.46),(125.7,20.46),(125.7,54.1),(115.96,54.1),(97.32,20.4),(97.32,11.79),(116.4,11.79)],[(105.31,20.46),(116.4,41.75),(116.4,20.46)]]
    ]
    p=V(F(u,v,d))
    norm=(V(F(u+.001,v,d))-p).cross(V(F(u,v+.001,d))-p)
    if norm.dot(V(F(u,v,d+.001))-p)<0:w=-w
    for loops in outlines:
        # A constrained tessellation keeps the vinyl close to the bowed
        # face without long sliver triangles catching false highlights.
        def inside(x,y,loop):
            crossings=0
            for (ax,ay),(bx,by) in zip(loop,loop[1:]+loop[:1]):
                if (ay>y)!=(by>y) and x<(bx-ax)*(y-ay)/(by-ay)+ax:crossings+=1
            return crossings%2==1
        def paint(x,y):
            return inside(x,y,loops[0]) and all(not inside(x,y,loop) for loop in loops[1:])
        pts=[];edges=[]
        for loop in loops:
            st=len(pts)
            for a,b in zip(loop,loop[1:]+loop[:1]):
                n=max(1,math.ceil((V(a)-V(b)).length/4.))
                pts.extend(mix(V(a),V(b),i/n) for i in range(n))
            edges.extend((i,i+1) for i in range(st,len(pts)-1))
            edges.append((len(pts)-1,st))
        xmin=min(p.x for p in pts);xmax=max(p.x for p in pts)
        for y in np.arange(1.713,55,3.378):
            for x in np.arange(xmin+1.302,xmax,3.563):
                if paint(x,y):pts.append(V((x,y)))
        pp,_,tt,*_=delaunay_2d_cdt(pts,edges,[],0,.0001,False)
        fs=[]
        for tri in tt:
            ps=[pp[i] for i in tri]
            mid=sum(ps,V((0,0)))/len(ps)
            if not paint(mid.x,mid.y):continue
            if abs(area(ps))>1.e-8:fs.append(tri if area(ps)>0 else tri[::-1])
        keep=sorted({i for face in fs for i in face})
        new={i:j for j,i in enumerate(keep)}
        vs=[F(u+(pp[k].x/132.1-.5)*w,v+(pp[k].y/55-.5)*h,d) for k in keep]
        geo(name,M,vs,[tuple(new[i] for i in face) for face in fs],False)
def word(name,M,F,text,u,v,w,h,d,font='Bold',weight=0,italic=0):
    if text=='8614':
        fleet_number(name,M,F,u,v,w,h,d)
        return
    # Convert outlines here so the final files have no font dependency.
    fpath='/usr/share/fonts/liberation/LiberationSans-'+font+'.ttf'
    curve=bpy.data.curves.new('temporary lettering',type='FONT')
    curve.font=bpy.data.fonts.load(fpath,check_existing=True)
    curve.body=text;curve.size=1;curve.resolution_u=18;curve.offset=weight;curve.shear=italic
    ob=bpy.data.objects.new('lettering',curve)
    scene.collection.objects.link(ob)
    bpy.context.view_layer.update()
    m=bpy.data.meshes.new_from_object(ob.evaluated_get(bpy.context.evaluated_depsgraph_get()))
    bm=bmesh.new();bm.from_mesh(m)
    # Weld each glyph, then add edges only where surface projection needs them.
    bmesh.ops.remove_doubles(bm,verts=list(bm.verts),dist=.000005)
    bm.verts.ensure_lookup_table(); bm.verts.index_update()
    x1,x2=min(k.co.x for k in bm.verts),max(k.co.x for k in bm.verts)
    y1,y2=min(k.co.y for k in bm.verts),max(k.co.y for k in bm.verts)
    p=V(F(u,v,d));norm=(V(F(u+.0001,v,d))-p).cross(V(F(u,v+.0001,d))-p)
    if norm.dot(V(F(u,v,d+.001))-p)<0:w=-w
    vs=[F(u+w*((k.co.x-x1)/(x2-x1)-.5),v+h*((k.co.y-y1)/(y2-y1)-.5),d) for k in bm.verts]
    fs=[tuple(k.index for k in face.verts) for face in bm.faces]
    geo(name,M,vs,fs,False)
    bm.free();bpy.data.meshes.remove(m);bpy.data.objects.remove(ob,do_unlink=True);bpy.data.curves.remove(curve)

# Split-lens marker family. The broad corner lights have faceted reflectors
# beneath the rounded covers, with more subdued daytime side repeaters.
def marker(F,u,v,d,w,h,redlamp=False,lit=False,soft=False,depth_limit=.015):
    a,b,c,lens=(red,redref,redlit,lensred) if redlamp else (amb,ambref,amblit,lensamb)
    r=min(w,h)*(.295 if soft else .145)
    t=min(min(w,h)*.21,depth_limit)
    pad('Lamp • bezels',darkmetal if not soft else seam,F,u,v,w,h,r,d-.002,d+t*.36,t*.22,6)
    pad('Lamp • outer lenses',a,F,u,v,w*.89,h*.82,r*.81,d+t*.28,d+t,r*.49,6)
    pad('Lamp • reflectors',b,F,u,v,w*.743,h*.624,r*.56,d+t*.82,d+t*1.018,r*.14,5)
    e=min(w,h)
    count=max(3,round(w/e*3.7))
    for i,x in enumerate(seq(-w*.31,w*.31,count-1)):
        pad('Lamp • prisms',c if lit and i in [count//2,(count-1)//2] else b if i%2 else a,F,u+x,v,w*.46/count,h*(.35 if lit else .45),e*.022,d+t*.97,d+t*1.055,e*.009,2)
    # Fresnel ribs and three refractive prisms under the domed cover.
    for k in (-1,1):
        pad('Lamp • Fresnel ribs',b,F,u,v+k*h*.231,w*.705,h*.067,e*.023,d+t*1.006,d+t*1.077,e*.006,3)
    if lit:
        for x in (-.197,0,.197):
            disk('Lamp • beads',c if x==0 else b,F,u+w*x,v,e*(.094 if x==0 else .077),d+t*1.048,d+t*1.119,14,.00032)
    pad('Lamp • lens caps',lens,F,u,v,w*.837,h*.76,r*.78,d+t*.72,d+t*1.19,r*.36,6)

# Continuous curves on both elevations, with the high sweep entering
# the back window band and running around the rear service doors.
def redtop(x):
    return herm(x,[(-6.06,1.805,-.088),(-5.45,1.733,-.157),(-4.3,1.538,-.174),(-3,1.348,-.152),(-1.33,1.035,-.182),(.74,.741,-.079),(2.5,.649,-.014),(3.24,.642,0),(4,.642,0)])
def redbot(x):
    return herm(x,[(-6.06,1.554,-.096),(-5.44,1.491,-.157),(-4.2,1.285,-.162),(-3.05,1.107,-.162),(-1.4,.814,-.142),(.38,.629,-.048),(2.3,.591,0),(3.22,.591,0),(4,.591,0)])
def line_sill(x):
    return max(SILL,herm(x,[(-6.1,1.855,-.095),(-5.42,1.777,-.151),(-4.34,1.588,-.164),(-3.01,1.41,-.115),(-1.59,SILL,0.)]))
def bottom(x):return .224+.153*ramp(x,-4.85,-5.98)
def arch_edge(x,rad=.602):
    dx=min(abs(x-XF),abs(x-XR))
    if dx<rad:return ZA+sqrt(rad**2-dx**2)
    return bottom(x)
def pick(s):
    return 'Left' if s>0 else 'Right'
def ranges(s,start=AFT,end=FWD):
    if s>0:return [(start,end)]
    return [(start,DOORS[0][0]),(DOORS[0][1],DOORS[1][0]),(DOORS[1][1],end)]
def apath(xc,rad,low=.215,n=88):
    return [(xc-rad,low)]+[(xc+rad*cos(t),ZA+rad*sin(t)) for t in seq(pi,0,n)]+[(xc+rad,low)]
def fender(s,xc):
    part(pick(s)+(' • steer arch' if xc>0 else ' • drive arch'))
    F=side(s)
    # Rolled composite return with slim painted highlight and white-metal channel.
    # A closed U-channel swept around both spring points.
    def section(tag,mat,prof):
        curves=[proj(F,apath(xc,r),d) for r,d in prof]
        loft(tag,mat,list(zip(*curves)),cap=True)
    bead=[(.606,-.018),(.606,.006),(.609,.0115),(.612,.0125),(.617,.009),(.623,.003),(.626,-.002),(.626,-.012)]
    # At the lower skirt the painted lip changes to a flush black return.
    def spring(rad):
        a=math.asin((HIPS-ZA)/rad)
        return [(xc+rad*cos(t),ZA+rad*sin(t)) for t in seq(pi-a,a,88)]
    curves=[proj(F,spring(rad),d) for rad,d in bead]
    loft('Wheel opening • bead',silver,list(zip(*curves)),cap=True)
    for k in (-1,1):
        loft('Skirt • vertical welt',apron,[[F(xc+k*rad,z,d) for rad,d in bead] for z in (.217,ZA)]+[[F(xc+k*sqrt(rad*rad-(HIPS-ZA)**2),HIPS,d) for rad,d in bead]],cap=True)
    section('Wheel opening • reveal',rubber,[(.557,-.04),(.556,.005),(.56,.013),(.57,.016),(.604,.014),(.61,.008),(.613,-.011),(.606,-.043)])
    section('Wheel opening • cap',hard,[(.568,.014),(.57,.0168),(.604,.0175),(.611,.014),(.611,.012),(.589,.011)])
    # Black, open-bottom wheelhouse, dimensioned for the separate axle assemblies.
    yinner=.79 if xc>0 else .524
    section('Deep return',well,[(.570,-.018),(.559,-.058),(.558,yinner-Y),(.596,yinner-Y),(.599,-.021)])
    ps=apath(xc,.581,.238)
    poly('Inner splash wall',well,F,ps,yinner-Y-.016,yinner-Y+.005)
    for k in (-1,1):
        x=xc+k*.602
        for z in (.282,.448):
            disk('Fender clips',darkmetal,F,x-k*.028,z,.006,.015,.0185,12)
        if k==1:continue
        box('Mudguard',well,(x+.023,s*((Y+yinner)/2),.253),(.023,Y-yinner-.017,.228),.007)
        box('Mudguard • retainer',darkmetal,(x+.008,s*((Y+yinner)/2),.335),(.018,Y-yinner-.016,.046),.004)
        for y in seq(yinner+.036,Y-.042,4):
            disk('Mudguard • fixings',steel,lambda u,v,t:(x-t,s*u,v),y,.334,.007,0,.005,10)
def panels(s):
    part(pick(s)+' • lower coachwork')
    F=side(s)
    for a,c in ranges(s):
        # Wheel openings are cut directly into both skins.
        cuts=[j for j in (XR,XF) if a<j<c]
        spans=[];start=a
        for j in cuts:
            spans.append((start,j-.604));start=j+.604
            xs=[j+.604*cos(t) for t in seq(pi,0,112)]
            strip('Arch crown',silver,F,xs,lambda x:max(HIPS,ZA+sqrt(max(0,.604**2-sq(x-j)))),line_sill,0,-.042)
            for sg in (-1,1):
                x=j+sg*.604
                # Close the little reveal under the waist rail.
                box('Skirt end',apron,(x+sg*.012,s*(Y-.032),.399),(.025,.072,.349),.004)
        if c-start>.004:spans.append((start,c))
        for x0,x1 in spans:
            xs=seq(x0,x1,max(1,int((x1-x0)*12)))
            strip('Flank sheets',silver,F,xs,HIPS,line_sill,0,-.042)
            strip('Skirt substrate',well,F,xs,bottom,HIPS,-.009,-.053)
            strip('Divider rail',mid,F,xs,HIPS-.018,HIPS+.003,.0035,-.015)
            strip('Rail polished arris',al,F,xs,HIPS-.004,HIPS+.002,.005,.002)
            seams=[-5.594,-4.67,-4.085,-3.84,-3.03,-2.815,-2.274,-1.219,-.167,.567,1.169,1.82,3.003,3.135,4.37,4.58,5.51]
            if s<0:seams=[-5.59,-4.713,-4.11,-2.795,-1.1,-.17,1.58,2.942,3.1,4.4]
            seams=[x0]+[x for x in seams if x0+.09<x<x1-.09]+[x1]
            for lo,hi in zip(seams,seams[1:]):
                a0,b0=lo+.0028,hi-.0028
                if b0-a0<.006: continue
                # Extruded individual access doors with a slightly rolled perimeter.
                g=lambda x,v,t:F(x,mix(bottom(x),HIPS-.018,v),t)
                pad('Skirt access covers',apron,g,(a0+b0)/2,.5,b0-a0,.996,min(.014,(b0-a0)*.22),-.0093,.0029,.0028,4)
                if b0-a0<.17:continue
                for x in (a0+.044,b0-.044):
                    for z in (bottom(x)+.038,HIPS-.054):
                        stud('Flush quarter turns',al,F,x,z,.003,.007)
        for x in [-5.6,-4.71,-4.1,-2.634,-1.413,5.65]:
            if x<a+.015 or x>c-.015: continue
            lo=max(HIPS+.002,arch_edge(x))
            if lo<line_sill(x):trace('Body joints',seam,F,[(x,lo),(x,line_sill(x))],-.0003,.00155,8)
        # The stripe is painted across, and clipped by, each door aperture.
        lo=a;hi=min(3.175,c)
        if hi>lo:
            xs=seq(lo,hi,int((hi-lo)*40)+6)
            strip('Continuous crimson ribbon',stripe,F,xs,lambda x:max(redbot(x),arch_edge(x,.612)),redtop,.00135,None,s>0,2)
        if c-a>.06:
            xs=seq(a,c,max(2,int((c-a)*15)))
            strip('Window belt • lower silver edge',al,F,xs,lambda x:line_sill(x)-.005,lambda x:line_sill(x)+.004,.003,-.008)
    # Maintenance panels, high and low rear flank.
    for a,c,z0,z1 in [(-5.791,-4.721,.584,1.344),(-4.698,-4.117,.584,.984)]:
        w,h=c-a,z1-z0;u,v=(a+c)*.5,(z0+z1)*.5
        pad('Service panel reveal',seam,F,u,v,w,h,.013,-.002,.0015,.0009)
        pad('Service panels',silver,F,u,v,w-.006,h-.006,.011,.001,.004,.00125)
        for x in (a+.035,c-.035):
            for z in (z0+.038,z1-.035):
                stud('Service fasteners',nickel,F,x,z,.004,.009)
        if w<.7:continue
        x=u+.018;w=.621;h=.657;z=.968
        pad('Vent • surround',mid,F,x,z,w+.024,h+.03,.013,.003,.006,.001)
        pad('Vent • apertures',depth,F,x,z,w,h,.007,.005,.008,.001)
        band('Vent • thin return',al,F,x,z,w+.012,h+.011,.01,.006,.004,.012,.0014,6)
        for j in range(10):
            v=z+h*.5-.045-j*.063
            p=[(.008,v+.014),(.016,v+.014),(.021,v+.011),(.023,v+.007),(.023,v+.003),(.019,v-.002),(.01,v-.016),(.008,v-.018),(.006,v-.018)]
            loft('Vent • louvres',silver,[[(xx,s*(Y+o),zz) for o,zz in p] for xx in (x-w*.5+.002,x+w*.5-.002)],cap=True)
            strip('Vent • satin lips',al,F,[x-w*.5+.003,x+w*.5-.003],v+.008,v+.011,.0223,None,s>0)
            strip('Vent • return shadow',mid,F,[x-w*.5+.003,x+w*.5-.003],v-.019,v-.013,.0108,None,s>0)
        for i in range(1,8):
            x0=x-w/2+w*i/8
            box('Vent • screen',frame,(x0,s*(Y+.0087),z),(.0025,.001,h-.008))
        marker(F,a+.091,z0+.11,.004,.047,.079,True)
    # Small side identification, reflectors and panel screws.
    marker(F,-4.167,1.067,.002,.125,.081,False,True)
    marker(F,4.373,1.058,.001,.131,.081,False,True)
    marker(F,4.367,1.282,.001,.076,.05,False,False)
    for x,z,isred in [(-4.146,.448,True),(-2.746,.452,False),(3.059,.452,False),(4.407,.441,False)]:
        marker(F,x,z,.003,.056 if x>4 else .081,.044,isred)
    if s<0:marker(F,-1.333,.454,.003,.05,.064,True)
    else:
        marker(F,-2.43,.67,.002,.094,.043)
        # The pearl finish curves below the operator's slider and
        # tapers to the belt just past the crown of the front wheel.
        def cheek_line(x):
            return SILL-.004-.413*sq((x-3.14)/(FWD-3.14))
        strip('Cowl • white shoulder',white,F,seq(3.14,FWD,92),cheek_line,SILL-.001,.00074,None,True,2)
        trace('Cowl • panel joints',mid,F,[(4.506,HIPS),(4.506,SILL)],.00063,.00138)
        for x in [4.542,5.532]:
            for z in [.624,1.291]:stud('Service fasteners',nickel,F,x,z,.001,.008)
    for z in seq(1.446,2.571,7):stud('Rear spine rivets',mid,F,-5.76,z,.0,.0068)
    word('SF TRANSIT',ink,F,'SF TRANSIT',1.579,1.056,1.805,.217,.00275,'Bold',.011,.21)
    for x in (XF,XR):fender(s,x)

def belly():
    part('Undertray')
    # Exterior only. Leave generous cutouts in the pan for the arches.
    for a,c in [(AFT,-4.85),(-4.85,XR-.588),(XR-.588,XR+.588),(XR+.588,XF-.588),(XF-.588,XF+.588),(XF+.588,FWD)]:
        width=.529 if a<=XR<=c else .795 if a<=XF<=c else 1.249
        grid('Opaque belly pans',well,[[(a,y,bottom(a)+.027),(c,y,bottom(c)+.027)] for y in [-width,width]],thick=[[(a,y,bottom(a)+.067),(c,y,bottom(c)+.067)] for y in [-width,width]])
    for s in (-1,1):
        box('Main stringers',well,(.261,s*.416,.249),(10.579,.121,.083),.014)
        box('Main stringer flanges',darkmetal,(.261,s*.416,.217),(10.589,.132,.019),.006)
    for x in (-4.582,-2.67,-1.286,-.154,1.07,2.29,3.005,4.681,5.42):
        box('Cross rails',well,(x,0,.239),(.097,2.362,.04),.009)
    for a,c in ((AFT,-4.73),(5.46,FWD)):
        box('Reinforcing valance',well,((a+c)/2,0,bottom(a)+.059),(c-a,2.47,.123),.017)

# Destination lettering is an actual matrix of amber lenses, including
# dormant pixels around the message. Draw each glyph in a 9 x 15 cell.
def glyph(char):
    g=set()
    def stroke(*points):
        for (x0,y0),(x1,y1) in zip(points,points[1:]):
            L=sq(x1-x0)+sq(y1-y0)
            for y in range(15):
                for x in range(9):
                    f=sat(((x-x0)*(x1-x0)+(y-y0)*(y1-y0))/max(1e-8,L))
                    if sq(x-mix(x0,x1,f))+sq(y-mix(y0,y1,f))<.91**2:g.add((x,y))
    if char=='3':
        stroke((.65,3),(3,.57),(5.6,.57),(7.45,2.45),(7.45,5),(5.4,7),(3.7,7))
        stroke((5.4,7),(7.45,9),(7.45,11.6),(5.6,13.46),(2.64,13.46),(.55,11.2))
    elif char=='8':
        stroke((2.55,.57),(5.42,.57),(7.45,2.56),(7.45,5.3),(5.51,7),(2.4,7),(.57,5.24),(.57,2.49),(2.55,.57))
        stroke((2.4,7),(.57,8.9),(.57,11.59),(2.55,13.45),(5.42,13.45),(7.45,11.56),(7.45,8.86),(5.51,7))
    elif char=='G':
        stroke((7.43,2.45),(5.6,.56),(2.54,.56),(.56,2.55),(.56,11.56),(2.54,13.44),(5.6,13.44),(7.45,11.5),(7.45,7),(4.55,7))
    elif char=='E':
        stroke((7.6,.56),(.56,.56),(.56,13.44),(7.6,13.44))
        stroke((.56,7),(6.32,7))
    elif char=='A':
        stroke((.52,13.46),(.55,8),(3.57,.55),(4.43,.55),(7.45,8),(7.45,13.46))
        stroke((.6,8.5),(7.4,8.5))
    elif char=='R':
        stroke((.55,13.46),(.55,.56),(5.46,.56),(7.46,2.54),(7.46,5.2),(5.44,7.24),(.55,7.24))
        stroke((4.22,7.24),(7.62,13.45))
    elif char=='Y':
        stroke((.42,.56),(4,7.3),(7.58,.56));stroke((4,7.3),(4,13.46))
    if char=='3':g.update((x,8) for x in range(4,7))
    if char=='8':g.update((x,8) for x in range(2,7))
    if char=='E':g.update((x,8) for x in range(1,7))
    if char=='G':g.update((x,8) for x in range(5,8))
    if char=='A':g.update((x,9) for x in range(1,8))
    if char=='R':g.update((x,8) for x in range(2,7))
    return g
def message(F,x,z,d,pitch,widen=1.,rev=False):
    # Local normal follows the support surface for each board.
    bits=set()
    for char,x0 in zip('38GEARY',[-42,-31,-11,0,11,22,33]):
        for u,v in glyph(char):bits.add((x0+u,7-v))
    for v in range(-8,9):
        for u in range(-51,52):
            up=x+(u+.5)*pitch*widen;vp=z+pitch*v
            if (u,v) in bits:
                disk('Matrix • powered lenses',signlit,F,up,vp,pitch*.474,d,d+.00175,12,.00037)
                film('Matrix • light',signcore,F,ell(up,vp,pitch*.312,pitch*.326,10),d+.00181,rev)
            else:film('Matrix • inactive',signoff,F,ell(up,vp,pitch*.235,pitch*.235,8),d+.00012,rev)

def window(s,a,c,i,driver=False,sign=False):
    w=c-a;h=HEAD-SILL
    u=(a+c)*.5;v=h*.5
    part(pick(s)+(' • driver window' if driver else f' • window bay {i:02}'))
    F=lambda x,t,d:(x,s*(Y+d),SILL+t+(line_sill(x)-SILL)*sat(1.-t/(h-.34)))
    wx=w-(.151 if w>1.4 else .114);hz=h-.116
    if driver:wx=w-.095;hz=h-.113
    # Exterior porcelain frit and tall double tracks.
    out=rr(u,v,w,h,.0001,10,14,4)
    inner=rr(u,v,wx-.02,hz-.02,.051,10,14,4)
    ring('Pillars and black mask',frit,F,out,inner,-.058,.0001)
    for x in (a+.002,c-.002):
        pad('Joint',rubber,F,x,h/2,.004,h-.006,.0015,.0001,.002,.0005)
    band('Casing',rubber,F,u,v,wx+.031,hz+.031,.068,.028,-.048,.007,.005,8,12,2)
    band('Casing',frame,F,u,v,wx+.008,hz+.008,.054,.031,-.030,.012,.004,8,12,2)
    band('Gasket • main',rubber,F,u,v,wx-.036,hz-.036,.039,.016,-.015,.0075,.003,8,12,2)
    if not driver:
        split=h-.298
        z0=(v-hz*.5+.026)
        v0=(z0+split)/2
        h0=split-z0
        # Slight return at glass edges gives a black ceramic surround.
        band('Lower • perimeter',frit,F,u,v0,wx-.05,h0,.027,.019,-.021,-.004,.0016,8,12,3)
        ps=rr(u,v0,wx-.071,h0-.022,.023,9,24,3)
        curved_fill('Lower • glazing',glass,F,ps,-.010,s>0,4)
        ztop=(v+hz*.5-.019)
        d=(ztop-split)*.5
        pad('Transom • lower rail',black,F,u,split,wx-.025,.061,.015,-.036,.017,.0048,5)
        pad('Transom • drip edge',frame,F,u,split+.012,wx-.016,.021,.006,.006,.020,.003)
        pad('Transom • ridge',steel,F,u,split+.017,wx-.04,.004,.001,.0184,.0206,.0008)
        if sign:
            pad('Route case',black,F,u,split+d,wx-.022,2*d+.015,.021,-.081,-.002,.0055,8)
            pad('Route mask',signbase,F,u,split+d,wx-.05,2*d-.022,.014,-.003,.001,.0017)
            band('Route gasket',frame,F,u,split+d,wx-.031,2*d+.014,.023,.019,-.004,.009,.0035,7)
            message(F,u,split+d+.007,.0017,.00991,1.13,s>0)
            film('Route lens',signcover,F,rr(u,split+d,wx-.059,2*d-.01,.017,8),.006,s>0)
        else:
            band('Quarterlight • hinged frame',black,F,u,split+d,wx-.029,2*d,.028,.024,-.016,.011,.0038,7)
            band('Quarterlight • rolled seal',rubber,F,u,split+d,wx-.067,2*d-.038,.015,.011,-.023,.004,.0018,6)
            film('Quarterlight • glazing',glass,F,rr(u,split+d,wx-.076,2*d-.049,.014,6),-.008,s>0)
            for x in (u-wx*.363,u+wx*.363):
                pad('Quarterlight • hinge',darkmetal,F,x,ztop-.007,.083,.018,.005,-.004,.009,.0026)
                for j in (-1,1):stud('Quarterlight • pins',steel,F,x+j*.022,ztop-.006,.008,.0036)
            for x in ([u] if wx<1.4 else [u-wx*.241,u+wx*.241]):
                pad('Quarterlight • tabs',darkmetal,F,x,split+.04,.064,.024,.004,-.036,-.009,.0025)
                pad('Quarterlight • grip',hard,F,x,split+.042,.034,.007,.003,-.012,-.007,.002)
                for j in (-1,1):disk('Quarterlight • pins',steel,F,x+j*.023,split+.041,.003,-.010,-.008,8)
    else:
        xm=u-.042
        for j,(p0,p1) in enumerate(((u-wx/2+.029,xm),(xm,u+wx/2-.029))):
            w0=p1-p0
            midx=(p0+p1)*.5
            band('Sliding frame',frame,F,midx,v,w0,hz-.044,.025,.025,-.039,.006,.003,7)
            film('Driver • glazing',cabglass,F,rr(midx,v,w0-.038,hz-.084,.016,7),-.012+j*.009,s>0)
        pad('Slider stile',black,F,xm,v,.049,hz-.035,.009,-.049,.012,.004)
        pad('Slider release',frame,F,xm,v-.078,.042,.19,.015,.01,.016,.002)
        for x in [u-wx*.37,u+wx*.37]:
            pad('Window • drain',depth,F,x,.084,.041,.007,.003,.005,.008)
def door(a,c,index):
    F=side(-1)
    tag='Entrance' if index==1 else 'Exit'
    u=(a+c)/2;w=c-a
    part(tag+' • frame')
    pad('Transom housing',black,F,u,2.548,w,.11,.008,-.094,.006,.004)
    pad('Top rain deflector',frame,F,u,2.508,w+.014,.036,.008,-.023,.0205,.006)
    pad('Rain deflector satin lip',steel,F,u,2.521,w,.005,.002,.015,.021,.001)
    for x in (a+.022,c-.022):
        pad('Door jamb',black,F,x,1.392,.047,2.335,.008,-.098,.005,.004)
        pad('Door jamb • strip',rubber,F,x,1.388,.022,2.302,.006,-.00,.011,.002)
        for z in (.342,1.241,2.444):stud('Jamb fixings',steel,F,x,z,.011,.0047)
    pad('Step • sill',rubber,F,u,.278,w-.02,.103,.006,-.136,.0055,.004)
    pad('Sill • alloy',al,F,u,.294,w-.105,.061,.003,-.123,.011,.002)
    pad('Sill • tread yellow',safety,F,u,.295,w-.133,.039,.0025,.009,.013,.0016)
    for x in (a+.079,c-.079):
        stud('Step bolts',steel,F,x,.293,.013,.0052)
    for z in (.263,.321):
        trace('Sill • tread edge',bright,F,[(a+.063,z),(c-.063,z)],.0114,.0018,8)
    for d in (-.112,-.092,-.074,-.051,-.034):
        rod('Sill • non-slip strips',hard,F(a+.08,.325,d),F(c-.08,.325,d),.0025,8)
    for z in (.248,.258):pad('Sill • ribs',frame,F,u,z,w-.12,.006,.001,-.018,.009,.0008)
    for k in (-1,1):
        part(tag+(' • aft leaf' if k==-1 else ' • fore leaf'))
        lo,hi=(a+.042,u-.003) if k<0 else (u+.003,c-.042)
        du=(lo+hi)*.5
        dw=hi-lo
        base,head=.325,2.489
        dz=(head+base)/2
        dh=head-base
        gl,gh=.533,2.385
        gz=(gl+gh)*.5
        gw=dw-.135
        outer=rr(du,dz,dw,dh,.009,6)
        inside=rr(du,gz,gw,gh-gl,.014,6)
        ring('Leaf • pressed frame',frame,F,outer,inside,-.069,-.009)
        band('Leaf • surround',black,F,du,dz,dw,dh,.009,.017,-.036,.001,.0028,6)
        band('Leaf • sash',black,F,du,gz,gw+.054,gh-gl+.049,.02,.034,-.061,-.002,.0038,7)
        band('Leaf • window gasket',rubber,F,du,gz,gw+.008,gh-gl+.008,.014,.019,-.035,-.006,.002,6)
        film('Leaf • glass',doorglass,F,rr(du,gz,gw-.017,gh-gl-.017,.01,7),-.018)
        for x in (lo+.03,hi-.03):
            pad('Leaf • vertical rib',darkmetal,F,x,dz,.012,dh-.036,.003,-.011,-.004,.002)
        pad('Lower rail',hard,F,du,.419,dw-.048,.138,.006,-.013,-.006,.0028)
        pad('Bottom seal',rubber,F,du,.343,dw-.01,.035,.006,-.062,.0005,.003)
        xu=du+k*.099
        pad('Handle • liner',black,F,xu,.43,.206,.042,.007,-.008,-.001,.002)
        pad('Handle • pocket',depth,F,xu,.429,.19,.03,.005,-.003,.0,.0012)
        pad('Handle • lip',frame,F,xu,.438,.18,.007,.003,0,.003,.0011)
        # Door-leaf safety bar, fixed to the leaf at the joints.
        post=u+k*.145
        bar=[(post,.519),(post,1.129),(u+k*.149,1.166),(u+k*.467,1.691)]
        tube('Leaf • yellow rail',safety,proj(F,bar,-.061),.018,16,False,.047)
        tube('Leaf • stainless edge',al,proj(F,[(u+k*.109,.513),(u+k*.109,2.405)],-.049),.0117,14)
        # Narrow steel land joining the upper fitting to the outer stile.
        pad('Rail fittings',darkmetal,F,u+k*.503,1.691,.105,.033,.012,-.079,-.056,.004,5)
        for x,z in (bar[0],bar[-1]):
            disk('Rail fittings',steel,F,x,z,.023,-.084,-.042,16,.003)
            disk('Rail fittings',safety,F,x,z,.019,-.047,-.035,16,.003)
        for z in (.497,2.409):
            for x in (lo+.048,hi-.048):stud('Leaf screws',steel,F,x,z,-.008,.0042)
        for z in (.374,2.452):
            for x in (lo+.028,hi-.028):
                disk('Leaf • cap screws',steel,F,x,z,.0057,-.013,-.003,12,.001)
                disk('Leaf • cap screws',depth,F,x,z,.002,-.0031,-.0025,6)
        pad('Leaf • meeting stiles',rubber,F,u+k*.014,dz,.027,dh,.004,-.068,.002,.003)
def sides():
    for s in (-1,1):
        panels(s)
        part(pick(s)+' • rear quarter')
        F=side(s)
        xs=seq(AFT,-5.445,12)
        strip('Pillar • white',white,F,xs,line_sill,HEAD,0,-.058)
        strip('Pillar • black-out',frit,F,seq(-5.596,-5.444,9),line_sill,HEAD,.001,-.009)
        for x in (-5.592,AFT+.01):
            trace('Pillar • joints',seam,F,[(x,line_sill(x)),(x,HEAD)],.0005,.00145)
    for i,(a,c) in enumerate([(-5.445,-3.727),(-3.727,-1.612),(-1.612,.482),(.482,2.47),(2.47,4.506),(4.506,FWD)]):
        window(1,a,c,i+1,driver=(i==5))
    for i,(a,c) in enumerate([(-5.445,-3.518),(-3.518,-2.635),(-1.413,.421),(.421,2.467),(2.467,4.45)]):
        window(-1,a,c,i+1,sign=i==4)
    for i,(a,c) in enumerate(DOORS):door(a,c,i)
    part('Entrance • corner post')
    box('Black post',frame,((5.658+FWD)/2,-(Y-.041),1.412),(FWD-5.658,.085,2.377),.004)
    belly()
log('sides')
sides()

# The front cap is lofted over two transverse creases. Both creases lift
# toward the corners, between the wrap-around bumper and the glass ledge.
def curve_end(y,w=Y,r=.19):
    t=max(0.,(abs(y)-w+r)/r)
    return sqrt(max(0.,1.-t*t))
def transverse(w=Y,r=.19,m=42,n=26):
    vals=seq(0,w-r,m)+[w-r+r*sin(t) for t in seq(0,pi/2,n)[1:]]
    return [-v for v in vals[:0:-1]]+vals

def cowl_y(y):return 1.108+.067*(abs(y)/Y)**2.65+.064*(abs(y)/Y)**12
def chine_y(y):return .849+.122*(abs(y)/Y)**2.45
def tip(y,z):
    # Windscreen has a small rake and a compound bow, becoming flatter at the header.
    v=abs(y)/Y
    shoulder=cowl_y(y)
    line=chine_y(y)
    if z<line:
        crown=5.915-.024*sq((line-z)/max(.01,line-.587))-.012*sq(v)
    elif z<shoulder:
        crown=mix(5.915-.012*sq(v),5.869,(z-line)/(shoulder-line))
    elif z<shoulder+.015:
        crown=mix(5.869,5.883,ramp(z,shoulder,shoulder+.015))
    elif z<1.349:
        crown=mix(5.883,5.865,ramp(z,shoulder+.015,1.349))
    else:
        crown=herm(z,[(1.349,5.865,-.075),(2.531,5.766,-.096),(2.827,5.726,-.222),(2.953,5.706,-1.15)])
    return FWD+(crown-FWD-(.046-.025*ramp(z,1.35,2.87))*sq(v))*curve_end(y,Y,.207)
def nose(y,z,d=0):return (tip(y,z)+d,y,z)
def facepx(p,q):return ((p-626.5)*.002725,(1205-q)*.002666)
def front_skin():
    part('Nose • coachwork')
    ys=transverse(Y,.207,76,38)
    outer=[];inner=[]
    for j in range(4):
        for f in seq(0,1,[6,8,2,6][j])[(1 if j else 0):]:
            a=[];b=[]
            for y in ys:
                levels=[.64,chine_y(y),cowl_y(y),cowl_y(y)+.015,1.349]
                z=mix(levels[j],levels[j+1],f)
                p=nose(y,z)
                a.append(p);b.append((p[0]-.039*curve_end(y,Y,.207),y*(1-.034/Y),z))
            outer.append(a);inner.append(b)
    grid('Moulded front mask',white,outer,thick=inner,sharp=6.5)
    # A cooler, pearl-grey moulding runs beneath the raised lower chine.
    _,_,slots,indices,*_ = buffers[group+' | Moulded front mask']
    slots.append(mat('Fascia • oyster pearl','d4d6dc',.195,.305,.25))
    indices[:6*(len(ys)-1)]=[1]*(6*(len(ys)-1))
    # Break-lines on the white panel, wheel-side cheeks, tow cover and service lid.
    for s in (-1,1):
        pxy=[(s*(.719+t*.035),.643+.207*t) for t in seq(0,1,8)]
        pxy.extend([(s*(.754+.019*t),mix(.85,cowl_y(.78),t)) for t in seq(.03,1,13)])
        trace('Fascia • joints',mid,nose,pxy,.00025,.0014)
        xlim=1.133 if s<0 else .982
        p=[(s*x,cowl_y(x)+.0115) for x in seq(0.,xlim-.025,76)]
        p+=path_smooth([p[-1],(xlim*s,cowl_y(xlim)+.0115),((xlim+.008)*s,cowl_y(xlim)+.04)],.023,9)[1:]
        y0,z0=p[-1]
        p+=[(mix(y0,s*(xlim+.028),t),mix(z0,1.373,t)) for t in seq(0,1,18)[1:]]
        trace('Service lid • upper',seam,nose,p,.001,.00128)
        trace('Headlamp • shoulder',mid,nose,[(s*(.719+.064*t),.648+.181*t) for t in seq(0,1,9)],.0008,.0017)
        # Return around the front corner.
        marker(side(s),5.739,.83,-.009,.049,.142,False,False,True)
    trimpath=rr(0,.751,1.227,.149,.042,10,46,4)
    trace('Recessed tow panel',seam,nose,trimpath,.001,.0048,12,True)
    trace('Recessed tow panel',white,nose,outline(trimpath,.004),.001,.0036,10,True)
    ps=[(0,mix(.867,1.104,t)) for t in seq(0,1,9)]
    trace('Embossed centre ridge',white,nose,ps,.0003,.0017)
    word('Fleet • 8614',ink,nose,'8614',-.917,1.262,.354,.144,.0026,'Bold',.003)
def cubic(ctrl,n=12):
    a,b,c,d=map(V,ctrl)
    return [tuple(a*(1-t)**3+3*b*t*(1-t)**2+3*c*t*t*(1-t)+d*t**3) for t in seq(0,1,n)]
def chain(segments,n=12):
    out=[segments[0]]
    for k in range(1,len(segments),3):
        out+=cubic(segments[k-1:k+3],n)[1:]
    if (V(out[-1])-V(out[0])).length<1e-5:out.pop()
    return out
def louver_lens(F,u,v,r,d,accent=False):
    # Silvered stepped parabolic bowl, Fresnel rings, centre cap and moulded flutes.
    q=V(F(u,v,d))
    flip=(V(F(u+.001,v,d))-q).cross(V(F(u,v+.001,d))-q).dot(V(F(u,v,d+.001))-q)<0
    disk('Projector bodies',dim,F,u,v,r*1.145,d-.012,d+.0025,64,.001)
    trim('Projector rings',bright,F,u,v,r,r,[(.133*r,d),(.122*r,d+.008),(.082*r,d+.012),(.035*r,d+.013),(.005*r,d+.012),(-.015*r,d+.007),(-.022*r,d-.003)],72)
    trim('Projector rings',darkmetal,F,u,v,r,r,[(.011*r,d+.009),(.004*r,d+.012),(-.029*r,d+.012),(-.05*r,d+.008),(-.04*r,d+.006)],72)
    for k in range(36):
        t0,t1=2*pi*k/36,2*pi*(k+1)/36
        # Reflector facets steepen near the perimeter.
        pts=[[(F(u+r*ra*cos(a),v+r*ra*sin(a),d+dz)) for a in seq(t0,t1,3)] for ra,dz in [(.325,.001),(.54,.004),(.89,.006),(.962,.010)]]
        grid('Reflector facets',[al,bright,lamp,bright][k%4],pts,not flip)
    for kk in (.335,.37,.55,.85,.88):
        trace('Optic rings',bright,F,ell(u,v,r*kk,r*kk,64),d+.007,.00115,8,True)
    disk('Headlamp bulb',lamp if accent else bulb,F,u,v,r*(.41 if accent else .31),d+.005,d+.015,36,.003)
    disk('Bulb • core',bright if accent else bulb,F,u,v,r*.18,d+.011,d+.0175,28,.002)
    if accent:
        disk('Bulb • cap',dim,F,u,v,r*.095,d+.016,d+.019,18,.0006)
    # Narrow ribs above and below the horizontal splitter.
    for i in range(-16,17):
        x=r*i/17
        z1=sqrt(max(r*r*.888-x*x,0))
        z0=max(.003,sqrt(max(r*r*.105-x*x,0)))
        if z1<=z0:continue
        for k in (-1,1):
            rod('Lens flutes',lamp if i%3 else bright,F(u+x,v+k*z0,d+.0131),F(u+x,v+k*z1,d+.012),.00067,6)
    # Short, wide horizontal reflector steps around a central hotspot.
    trim('Optical • reflecting ring',bright,F,u,v,r*.756,r*.756,[(-.0012,d+.006),(.001,d+.006),(.001,d+.008),(-.0012,d+.008)],52)
    for k in (-1,1):
        for off in (.367,.441,.514,.586):
            w=sqrt(.85-off*off)*r
            rod('Optic • scatter lines',al,F(u-w,v+k*off*r,d+.011),F(u+w,v+k*off*r,d+.011),.00059,6)
    trace('Optic splitter',lamp,F,[(u-.91*r,v),(u+.91*r,v)],d+.016,.00245,8)
    curved_fill('Convex optical glass',covermat,lambda x,z,t:F(x,z,t+.0058*(1.-(sq(x-u)+sq(z-v))/sq(r))),ell(u,v,r*.953,r*.953,72),d+.015,flip,5)
def headlights(s):
    part(('Left' if s>0 else 'Right')+' • headlamp')
    # From the inboard foot, follow the swept top edge to the high outer tip.
    px=chain([(907,928),(911,912),(920,878),(931,868),(940,858),(1038,811),(1080,780),(1086,776),(1089,780),(1089,789),(1091,850),(1084,880),(1056,899),(1032,916),(952,929),(914,933),(909,934),(906,932),(907,928)],16)
    ps=[(s*y,z) for y,z in (facepx(*p) for p in px)]
    # Successive shaped rings have a real rolled edge, tapering to the body.
    def layer(name,M,profile):
        loft(name,M,[proj(nose,outline(ps,r),d) for r,d in profile],loop=True)
    layer('Wing • body chamfer',white,[(-.015,-.006),(-.014,.003),(-.006,.009),(0,.009),(.002,.005),(.003,-.004)])
    layer('Wing • elastomer',rubber,[(-.002,.001),(-.003,.01),(.001,.014),(.009,.016),(.015,.009),(.016,-.001)])
    layer('Wing • chrome bezel',bright,[(.008,.007),(.009,.017),(.013,.021),(.018,.021),(.025,.014),(.026,.008)])
    curved_fill('Wing • reflector bed',lamp,nose,outline(ps,.014),.012,False,10)
    layer('Wing • satin rim',dim,[(.021,.010),(.022,.016),(.027,.016),(.029,.011)])
    # A corner chamber with a miniature amber prismatic reflector.
    ay,az=facepx(1058,831)
    F=lambda y,z,t:nose(s*y,z,t)
    outer=chain([(1023,833),(1044,819),(1060,806),(1081,794),(1085,844),(1073,863),(1060,870),(1048,864),(1038,851),(1023,833)],10)
    reflector=[facepx(*p) for p in outer]
    curved_fill('Indicator backing',bright,F,reflector,.014,s<0,5)
    for j in range(11):
        y=mix(1.119,1.225,j/10)
        z=mix(.998,1.069,j/10)
        rod('Indicator • vertical prisms',lamp,F(y,z-.021,.016),F(y,z,.016),.00165,6)
    disk('Indicator • bowl',amb,F,ay,az,.054,.013,.021,56,.003)
    for k in range(36):
        a=pi*k/18
        ps1=[(ay+r*cos(a+o),az+r*sin(a+o)) for r,o in [(.013,0),(.049,-.079),(.052,.004),(.048,.08)]]
        film('Indicator • prism faces',ambref if k%3 else amb,F,ps1,.023,s<0)
    for r in (.016,.023,.028,.033,.039,.046,.051):
        trace('Indicator • Fresnel',ambref,F,ell(ay,az,r,r),.024,.001,7,True)
    for r,count in ((.024,11),(.035,15),(.045,18)):
        for k in range(count):
            t=pi*2*(k+.13)/count
            disk('Indicator • prisms',amblit if (k%5==2 and r<.03) else ambref,F,ay+r*cos(t),az+r*sin(t),.0033,.0235,.0265,8,.0008)
    disk('Indicator • light',amblit,F,ay,az,.0133,.021,.028,24,.002)
    curved_fill('Indicator • lens',lensamb,F,ell(ay,az,.051,.051,52),.028,s<0,6)
    for (p,q,rad) in ((1024,865,.0742),(965,884,.0585)):
        y,z=facepx(p,q)
        louver_lens(F,y,z,rad,.017,p==965)
    # Stepped triangular light guides moulded into the inboard toe.
    toe=[facepx(*p) for p in chain([(917,921),(920,915),(925,905),(929,902),(934,903),(948,916),(953,917),(942,919),(926,921),(917,921)],8)]
    curved_fill('Wing • toe reflector',al,F,toe,.016,s<0,4)
    trace('Wing • return',bright,F,toe,.019,.00195,8,True)
    for i in range(3):
        pxy=[facepx(921+i*4,918-i*5),facepx(950-i*7,915-i*4)]
        trace('Wing • light pipe',bright,F,pxy,.022,.0025)
    # The clear cover follows the whole corner without hiding the optics.
    curved_fill('Wing • lens',covermat,nose,outline(ps,.012),.0415,False,14)
    layer('Wing • lens return',covermat,[(.012,.018),(.012,.0415),(.014,.04),(.014,.016)])

def bumper(front):
    label='Front' if front else 'Rear'
    part(label+' • impact bar')
    X=6.012 if front else -6.096
    j=1 if front else -1
    xt=5.672 if front else -5.705
    y0=.729 if front else .793
    width=1.2955
    cr=.223 if front else .157
    zb=.266 if front else .294
    zt=.637 if front else .646
    # Normal offset of the contour is measured into the bumper.
    def B(y,z,inset):
        k=sat((abs(y)-(width-cr))/cr)
        d=abs(y)/width
        x=xt+(X-xt-j*(.025*d*d+inset))*sqrt(max(0,1-k*k))
        return (x,y-copysign(inset*k*k,y),z+.014*sq(d)*(1-ramp(z,zt-.1,zt)))
    prof=[(.109,zb+.015),(.073,zb+.001),(.043,zb),(.031,zb+.002),(.022,zb+.006),(.014,zb+.013),(.009,zb+.022),(.005,zb+.031),(.003,zb+.046),(.002,zb+.078),(.004,zb+.089),(.008,zb+.094),(.008,zb+.096),(.004,zb+.099),(.001,zb+.106),(0,zb+.115),(0,zt-.043),(.002,zt-.029),(.007,zt-.019),(.014,zt-.012),(.023,zt-.007),(.032,zt-.003),(.049,zt-.0005),(.128,zt+.001),(.24,zt-.007),(.244,zb+.023)]
    for lo,hi in [(-width,-y0-.0022),(-y0+.0022,y0-.0022),(y0+.0022,width)]:
        ys=[lo]+[y for y in transverse(width,cr,46,32) if lo+.0001<y<hi-.0001]+[hi]
        contours=[]
        for i,y in enumerate(ys):
            contour=[]
            for d,z in prof:
                x,u,v=B(y,z,d)
                if abs(y)>width-1e-5 and d>.045:
                    # Boxed ends return to the stainless caps at the door and rear hatch.
                    x-=j*(d-.045)*.025
                contour.append((x,u,v))
            contours.append(contour)
        loft('Corner pads' if lo>0 or hi<0 else 'Centre pad',bumpmat,contours,cap=True,sharp=34)
    for k in (-1,1):
        loft('Expansion joints',depth,[[B(k*(y0+f),z,d+.003) for d,z in prof] for f in (-.0028,.0028)],cap=True)
    # Flexible horizontal lip and tucked-under mounting apron.
    ys=transverse(width-.012,cr,44,22)
    pp=[(.102,zt-.008),(.109,zt+.008),(.12,zt+.014),(.27,zt+.014),(.27,zt-.009)]
    loft('Upper welt',rubber,[[B(y,z,d) for d,z in pp] for y in ys],cap=True)
    box('Impact beam',well,((xt+X)/2,0,zb+.104),(abs(xt-X)*.559,2.045,.281),.036)
    box('Underside valance',well,(xt-j*.07,0,zb-.014),(.43,2.142,.071),.019)
    for y in (-.66,0,.66):
        box('Beam mounts',darkmetal,(xt-.09*j,y,zb+.02),(.457,.209,.139),.019)
    if not front:
        for s in (-1,1):
            marker(lambda u,v,t:B(u,v,-t),s*1.026,.498,.0009,.154,.078,True,False,True,.0094)
    else:
        box('Lower valance • centre',hard,(5.79,0,.237),(.234,1.104,.081),.012)
        for s in (-1,1):
            disk('Lower valance • fixing',steel,lambda u,v,t:(5.903+t,u,v),s*.49,.238,.014,.001,.008,16,.002)
            stud('Lower valance • fixing',nickel,lambda u,v,t:(5.903+t,u,v),s*.49,.238,.008,.0075)
log('nose')
front_skin()
for s in (-1,1):headlights(s)
bumper(True)
bumper(False)

# The glass, masks and coamings all follow the same gently raked bow.
# Build each windscreen half with its own edge print and centre seal.
RW=1.231
WH=1.174
SW=1.211
SH=.332
def lowerlip(y):return 1.37+.029*sq(y/RW)
def headerlip(y):return 2.544-.012*sq(y/SW)
def wing_y(v):return mix(RW,SW,sat(v/WH))
def WF(u,v,d):
    y=u*wing_y(v)/RW
    return nose(y,mix(lowerlip(y),headerlip(y),v/WH),d)
def SF(u,v,d):
    y=u*(1-.021*sq(v/SH))
    return nose(y,headerlip(y)+v*(1-.085*sq(y/SW)),d)
def roofheight(y):
    return ROOF-.021*sq(y/Y)-.138*(1-curve_end(y,Y,.162))
def edge_front(y):return roofheight(y)-.033
def edge_back(y):return roofheight(y)-.045
def square_edge(w,h,r,n,nu,nv):
    # Sample a rectangular boundary with the same correspondence as its
    # rounded aperture. No pinched fans of triangles at the four corners.
    p=rr(0,h/2,w,h,r,n,nu,nv)
    result=[]
    for u,v in p:
        x=abs(u)-w/2+r;y=abs(v-h/2)-h/2+r
        if x>=-1e-7 and y>=-1e-7:
            scale=r/max(x,y)
            u=sgn(u)*(w/2-r+x*scale)
            v=h/2+sgn(v-h/2)*(h/2-r+y*scale)
        result.append((u,v))
    return result
def border_surface(label,m,Fouter,Finner,outer,inner,bk,fr,steps=7):
    # Interpolate in the actual yz plane to keep a fair surface at the corners.
    rings=[]
    for t in seq(0,1,steps)+seq(1,0,steps):
        f=(fr if len(rings)<=steps else bk)
        row=[]
        for a,b in zip(outer,inner):
            _,y0,z0=Fouter(*a,0)
            _,y1,z1=Finner(*b,0)
            y=mix(y0,y1,t)
            z=mix(z0,z1,t)
            x=tip(y,z)
            q=curve_end(y,Y,.207)
            row.append((x+f*(q if f<0 else 1),y+sgn(y)*f*(1.-q),z))
        rings.append(row)
    loft(label,m,rings,loop=True)
def windshield():
    part('Front • windscreen')
    w=2*RW
    outer=rr(0,WH/2,w,WH,(.14,.01,.01,.14),16,88,22)
    outside=square_edge(Y*2,1,.113,16,88,22)
    surround=lambda u,v,d:nose(u,mix(1.349,headerlip(u)+.0045,v),d)
    border_surface('White coaming',white,surround,WF,outside,outer,-.047,0,12)
    inner=rr(0,WH/2,w-.075,WH-.072,(.105,.004,.004,.105),16,88,22)
    ring('Windscreen • outer rubber',rubber,WF,outer,inner,-.05,.007)
    trace('Moulded bead',black,WF,outline(outer,.013),.008,.010,12,True)
    trace('Windscreen • lip',rubber,WF,outline(outer,.025),.011,.0055,10,True)
    for s in (-1,1):
        rad=(.11,.007,.009,.033) if s==1 else (.033,.009,.007,.11)
        radin=(.086,.041,.046,.045) if s==1 else (.045,.046,.041,.086)
        ps=rr(s*(RW/2-.009),WH/2,RW-.038,WH-.049,rad,14,60,22)
        ins=rr(s*(RW/2-.009),WH/2,RW-.086,WH-.098,radin,14,60,22)
        ring('Laminated edges',frit,WF,ps,ins,-.021,.002)
        curved_fill('Split panoramic glass',windscreen,WF,outline(ins,-.003),-.0005,False,24)
        # Thin inside lip and exterior lower corner registration mark.
        trace('Windscreen • lock strip',frame,WF,outline(ps,.006),.0055,.0034,8,True)
        pad('Corner stamps',darkmetal,WF,s*.765,.041,.071,.015,.003,.001,.00275,.0006,3)
        for k in range(5):
            pad('Corner stamps',steel,WF,s*.765+(k-2)*.012,.041,.003,.01,.0007,.0025,.0032,.00023,2)
        # Gutter over A-post extending to the lower outer seal.
        line=[(s*(wing_y(t)+.022),mix(1.379,2.548,t/WH)) for t in seq(0,WH,31)]
        trace('A pillar • drip rail',rubber,nose,line,.007,.0095,12)
        trace('A pillar • ridge',frame,nose,[(y+s*.007,z) for y,z in line],.009,.004,10)
    pad('Centre mullion',rubber,WF,0,WH*.5,.042,WH-.012,.007,-.057,.016,.004,6,1,16)
    trace('Centre mullion • key',frame,WF,[(0,z) for z in seq(.003,WH-.001,19)],.017,.0054)
    trace('Upper header',rubber,WF,[(y,WH-.004) for y in seq(-RW,RW,98)],.008,.0165,16)
    trace('Header • reveal',frame,WF,[(y,WH+.001) for y in seq(-RW,RW,98)],.018,.008,12)
    part('Front • destination header')
    outer=rr(0,SH/2,2*SW,SH,(.009,.156,.156,.009),18,90,9)
    inside=rr(0,SH/2,2*SW-.071,SH-.046,(.008,.132,.132,.008),18,90,9)
    border=square_edge(Y*2,1,.16,18,90,9)
    Fouter=lambda u,v,d:nose(u,mix(headerlip(u)-.0045,edge_front(u),v),d)
    border_surface('Pearl visor',white,Fouter,SF,border,outer,-.055,0,16)
    ring('Destination • seal',rubber,SF,outer,inside,-.051,.008)
    trace('Visor bead',black,SF,outline(outer,.012),.008,.011,12,True)
    # Sign can is opaque, with a softer outer lens spaced off the matrix.
    curved_fill('Black destination case',black,SF,outline(outer,.017),-.006,False,16)
    curved_fill('Enclosed header backplate',signbase,SF,outline(outer,.017),-.048,True,12)
    Fboard=lambda u,v,d:SF(u,v,d)
    panel=rr(0,SH*.5,1.458,.240,.014,8,70,5)
    curved_fill('Route • board',signbase,Fboard,panel,.0005,False,14)
    message(Fboard,0,SH*.50,.0018,.01253,1.075)
    curved_fill('Destination glazing',signcover,SF,outline(outer,.024),.0096,False,15)
    for u in (-.968,-.207,0,.207,.968):
        z=2.918-.039*(abs(u)/.968)**2
        marker(nose,u,z,.001,.143 if abs(u)<.5 else .138,.064,False,True,True)
def wiper(s):
    part(('Left' if s>0 else 'Right')+' • wiper')
    # Parallelogram linkage and dual pivot boots on the coachwork.
    points=[(.524,1.263),(.579,1.263)]
    joints=[(.068,1.938),(.121,1.938)]
    for i,((u,v),(a,b)) in enumerate(zip(points,joints)):
        y=s*u
        disk('Base casting',rubber,nose,y,v,.035,-.006,.027,28,.004)
        disk('Spindles',darkmetal,nose,y,v,.027,.017,.071,28,.005)
        disk('Washers',steel,nose,y,v,.016,.066,.078,20,.0018)
        disk('Pivot nuts',nickel,nose,y,v,.008,.075,.082,6)
        p0=V(nose(y,v,.056))
        p1=V(nose(a*s,b,.046))
        e=(p1-p0).normalized()
        ortho=V((1,0,0)); cp=ortho.cross(e).normalized()
        # Flattened blade arm extrusion, with a spring channel and cap.
        def arm(t,h,w,o):
            p=mix(p0,p1,t)+ortho*o
            return [tuple(p+ortho*x+cp*y) for x,y in rr(0,0,h,w,min(.003,w*.4),3)]
        loft('Powder coated arms',darkmetal if not i else black,[arm(.0,.031,.031,0),arm(.102,.029,.028,0),arm(.154,.02,.019,.003),arm(.824,.019,.017,.004),arm(.924,.013,.015,.0001),arm(1,.012,.018,0)],cap=True)
        for t in (.15,.932):
            p=mix(p0,p1,t)
            rod('Ferrules',steel,p-.008*e,p+.008*e,.014 if t<.2 else .012,12)
        rod('Pivot caps',steel,p1-.011*ortho,p1+.011*ortho,.0135,18)
        rod('Pivot caps',nickel,p1+.011*ortho,p1+.015*ortho,.0065,12)
    # Boss, yoke, carrier and narrow rubber wiping edge.
    rod('Yoke',black,nose(.068*s,1.938,.039),nose(.121*s,1.938,.039),.012,14)
    cy=.081*s
    track=[(cy,z) for z in seq(1.484,2.243,24)]
    trace('Rubber blade',rubber,nose,track,.0057,.0064,10)
    trace('Carrier',darkmetal,nose,track,.015,.0058,10)
    trace('Blade bridge',frame,nose,[(cy,z) for z in seq(1.561,2.236,16)],.023,.0073,12)
    for z in (1.506,1.567,1.76,1.938,2.024,2.178,2.234):
        rod('Blade • clips',darkmetal,nose(cy,z,.007),nose(cy,z,.029),.009,10)
        disk('Blade • rivets',steel,nose,cy,z,.0031,.028,.032,12)
    rod('Adaptor',darkmetal,nose(cy,1.938,.012),nose(cy,1.938,.054),.012,16)
    tr=[nose(s*y,z,d) for y,z,d in [(.582,1.256,.039),(.511,1.324,.036),(.448,1.44,.027),(.123,1.923,.034),(.085,1.94,.024)]]
    tube('Washer line',rubber,tr,.0035,8,False,.023)
def mirrors(s):
    part('Mirror • '+pick(s))
    # Upper & lower bosses on the A-pillar, dual swept tubular arms.
    mount=side(s)
    pad('Pillar plate',rubber,mount,5.68,2.577,.156,.192,.024,-.052,.006,.004,8)
    pad('Hinge plate',darkmetal,mount,5.69,2.577,.113,.174,.021,-.022,.027,.008,7)
    rod('Pivot pin',black,(5.713,1.301*s,2.49),(5.713,1.301*s,2.671),.04,32)
    rod('Pivot pin • cap',steel,(5.713,1.301*s,2.671),(5.713,1.301*s,2.68),.0345,32)
    for z in (2.506,2.64):
        for x in (5.648,5.717):stud('Plate hardware',al,mount,x,z,.027,.0063)
    # Outer head faces aft with slight inboard yaw.
    x,y,z=5.961,s*1.438,2.223
    for i,(h,r) in enumerate(((2.624,.0265),(2.531,.018))):
        rad=.096 if not i else .071
        p0=V((5.709,1.298*s,h))
        dr=V((x,y,h))-p0;dr.normalize()
        start=V((x,y,h))-rad*dr
        p=[p0,start]
        for a in seq(0,pi/2,15)[1:]:
            p.append(start+dr*rad*sin(a)-V((0,0,rad*(1.-cos(a)))))
        p.append(V((x,y,2.389 if not i else 2.431)))
        tube('Mirror arms',hard if not i else darkmetal,p,r,24)
        rod('Root ferrule',darkmetal,p0,p0+dr*.047,r+.006,24)
    rod('Head swivel',rubber,(x,y,2.397),(x,y,2.431),.034,28)
    ang=s*.127
    U=(-sin(ang),cos(ang),0);N=(cos(ang),sin(ang),0)
    F=plane((x,y,z),U,(0,0,1),N)
    rows=[]
    for d,w,h,r in [(-.071,.177,.347,.035),(-.068,.195,.371,.042),(-.061,.205,.389,.044),(-.052,.211,.398,.046),(.028,.213,.397,.045),(.048,.206,.384,.041),(.059,.192,.366,.036),(.067,.169,.342,.033),(.071,.143,.318,.03),(.074,.105,.278,.029)]:
        rows.append(proj(F,rr(0,0,w,h,r,10,3,9),d))
    loft('Mirror shell',hard,rows,cap=True)
    band('Gasket',rubber,F,0,0,.203,.385,.042,.016,-.081,-.06,.0047,9,4,12)
    pad('Reflective element',mirror,F,0,0,.176,.358,.032,-.077,-.07,.0027,11)
    trace('Casing seam',black,F,rr(0,0,.212,.397,.044,10),-.045,.00175,8,True)
log('windscreen')
windshield()
for s in (-1,1):
    wiper(s)
    mirrors(s)

def carrier():
    part('Bike carrier • hinge')
    P=lambda y,z,t:(t,y,z)
    # Two pivot clevises bolt to the impact beam.
    for s in (-1,1):
        y=.224*s
        pad('Pivot back plates',darkmetal,P,y,.453,.085,.19,.012,6.001,6.033,.004)
        for dz in (-.065,.065):
            stud('Stainless pivot bolts',nickel,P,y,.453+dz,6.033,.009)
        for k in (-1,1):
            poly('Hinge cheeks',darkmetal,lambda x,z,t:(x,y+k*t,z),[(6.009,.352),(6.071,.352),(6.078,.368),(6.078,.478),(6.059,.505),(6.011,.511)],.021,.029)
            rod('Pivot pin',steel,(6.05,y+k*.025,.444),(6.05,y+k*.035,.444),.021,18)
            rod('Pivot nuts',nickel,(6.05,y+k*.034,.444),(6.05,y+k*.042,.444),.011,6)
        pad('Hinge cap',hard,P,y,.427,.05,.133,.007,6.055,6.082,.004)
        disk('Hinge cap • plated bolt',nickel,P,y,.443,.011,6.079,6.086,16,.001)
        disk('Hinge cap • recess',steel,P,y,.443,.0055,6.086,6.087,6)
        pad('Uprights',darkmetal,P,y,.783,.043,.741,.008,6.028,6.070,.004,6)
        pad('Uprights • web',black,P,y,.789,.027,.715,.004,6.069,6.0715,.001)
        for dz in (.663,.76,1.094,1.188):
            pad('Tray collars',black,P,y,dz,.055,.039,.005,6.025,6.079,.003)
            disk('Rivet heads',steel,P,y,dz,.0072,6.077,6.082,16,.001)
            disk('Rivet heads',al,P,y,dz,.0035,6.082,6.083,12)
    rod('Main hinge barrel',darkmetal,(6.036,-.219,.434),(6.036,.219,.434),.027,24)
    rod('Hinge tie',darkmetal,(6.039,-.253,.368),(6.039,.253,.368),.0115,16)
    rod('Tension spring',steel,(6.016,-.215,.569),(6.016,.215,.569),.008,12)
    for y in (-.032,.032):
        rod('Sleeve',black,(6.036,y-.012,.434),(6.036,y+.012,.434),.033,22)
    # Stainless central lock, spring clip and pull tab.
    pad('Latch housing',darkmetal,P,0,.511,.054,.186,.006,6.027,6.076,.003)
    pad('Latch boot',rubber,P,0,.526,.041,.134,.011,6.065,6.088,.004)
    pad('Locking tab',al,P,0,.589,.063,.033,.006,6.057,6.083,.003)
    pad('Locking tab • label',black,P,0,.593,.028,.007,.001,6.082,6.085,.001)
    rod('Retaining clip',nickel,(6.085,0,.389),(6.085,0,.494),.0052,12)
    for z in (.39,.493):disk('Retaining clip',steel,P,0,z,.0091,6.075,6.091,12,.001)
    part('Bike carrier • stowed trays')
    for j,z in enumerate((.706,1.136)):
        w=1.365+j*.028
        # Back and front tubes wrap into continuous pill-shaped pockets.
        for x in (5.982,6.068):
            tube('Cradle • rolled tubes',darkmetal,proj(P,rr(0,z,w,.093,.044,14,5),x),.0159,18,True,sidevec=(1,0,0))
        for s in (-1,1):
            y=s*(w/2-.035)
            for dz in (-.042,.042):
                rod('Cradle • returns',black,(5.982,y,z+dz),(6.068,y,z+dz),.013,16)
        for y in (-.442,0,.442):
            pad('Cradle • straps',black,P,y,z,.025,.102,.004,6.060,6.083,.003)
            for dz in (-.042,.042):
                rod('Cradle • straps',black,(5.98,y,z+dz),(6.083,y,z+dz),.013,12)
                rod('Cradle • wrap clips',hard,(6.068,y-.014,z+dz),(6.068,y+.014,z+dz),.0174,18)
            for x in (5.981,):
                rod('Cradle • back plates',black,(x,y,z-.047),(x,y,z+.047),.012,12)
            disk('Strap rivets',steel,P,y,z+.029,.0055,6.082,6.086,12)
        # Wire support rods and a tubular stop across the inner tray.
        for k in (-1,1):
            rod('Cross rods',darkmetal,(6.015,-.643,z+.036*k),(6.015,.643,z+.036*k),.008,12)
    tube('Folded hook',darkmetal,[(6.076,.041,1.032),(6.076,.639,1.032),(6.076,.677,1.053),(6.076,.677,1.129),(6.076,.578,1.129)],.0125,16,False,.036)
    tube('Folded cross tube',black,[(6.047,-.672,1.066),(6.047,-.688,1.136),(6.047,-.661,1.147),(6.047,.594,1.147)],.014,16,False,.02)
    for y,z in ((.058,1.032),(.609,1.081),(-.686,1.066)):
        pad('Moulded end stop',hard,P,y,z,.072 if y>.3 else .041,.032,.01,6.043,6.089,.007)
    rod('Hook clips',frame,(6.076,.443,1.027),(6.076,.443,1.102),.007,12)
    # Roller bumpers turn inward to rest on the mask.
    for y in (-.686,.683):
        rod('Stow stop',rubber,(5.845,y,1.072),(6.046,y,1.072),.023,19)
        disk('Stow stop • heads',darkmetal,P,y,1.072,.031,6.038,6.067,24,.004)
        disk('Stow stop • rivet',steel,P,y,1.072,.008,6.066,6.071,12,.0015)
    # The forward edge of the two strap saddles sets the 12.192 m envelope.
    for y in (-.442,.442):
        disk('Saddle pin',steel,P,y,1.175,.008,6.083,6.096,12,.0014)
carrier()

# Rear end: square service hatch with the cooling stack above. Positive
# screen-right on the rear elevation is the road vehicle's right side.
def rear(u,z,d=0):
    setback=.019*sq(u/Y)+.048*sq(ramp(z,1.44,2.962))
    q=curve_end(u,Y,.179)
    x=AFT+(-5.986-AFT+setback)*q
    return (x-d*q,-u-sgn(u)*d*sqrt(max(0,1-q*q)),z)
def rear_skin():
    part('Rear • coachwork')
    wu=1.064
    # Full-height white side returns and the metallic service hatch below.
    for s in (-1,1):
        us=[s*u for u in transverse(Y,.179,90,35) if u>wu]
        us=[s*wu]+us
        strip('Moulded corner returns',white,rear,us,.645,edge_back,0,-.047,steps=37)
        # Match the side stripe as it rounds the back corner behind each lamp.
        strip('Stripe • returns',stripe,rear,us,lambda u:redbot(rear(u,1.675)[0]),lambda u:min(redtop(rear(u,1.85)[0]),1.627+.17*ease((abs(u)-1.059)/.182)),.00155,None,s<0,3)
        strip('Side corner • insert',silver,rear,us,.65,lambda u:redbot(rear(u,1.665)[0])+.0005,.00094,None,s<0,4)
        for z in (.724,1.486):stud('Corner • fittings',mid,rear,s*1.048,z,.004,.011)
    strip('Upper cowl',white,rear,seq(-wu,wu,100),2.529,edge_back,0,-.045,steps=21)
    # Real, deeply recessed aperture. The inboard return hides the ends
    # of all eight blades when viewed along the bus.
    outer=rr(0,2.022,2*wu,1.014,.0001,14,65,18)
    hole=rr(0,2.022,1.984,.989,.071,14,65,18)
    ring('Shroud edge',white,rear,outer,hole,-.049,0)
    lower=rr(0,1.081,2*wu,.869,(.038,.004,.004,.038),10,61,14)
    frame0=rr(0,1.081,2*wu,.869,.00002,10,61,14)
    ring('Hatch closure',rubber,rear,frame0,outline(lower,.006),-.056,.001)
    curved_fill('Engine door',silver,rear,outline(lower,.004),.003,False,24)
    curved_fill('Engine door • back',well,rear,outline(lower,.004),-.05,True,9)
    def top(u):return 1.335+.137*ease((u+.746)/1.96)+.012*sq(u)
    def base(u):return top(u)-.166-.008*sq(u)
    strip('Crimson ribbon • tail',stripe,rear,seq(-wu+.006,wu-.006,80),base,top,.0045,None,False,3)
    for u in (-1.009,1.009):
        for z in (.719,1.481):stud('Hatch • quarter turns',al,rear,u,z,.004,.0135)
    for u in (-.256,.256):stud('Hatch • hardware',mid,rear,u,1.487,.004,.0052)
    disk('Keyhole escutcheon',al,rear,0,.966,.022,.0032,.013,32,.003)
    disk('Keyhole escutcheon',steel,rear,0,.966,.007,.012,.015,20)
    pad('Key slot',depth,rear,0,.966,.003,.01,.001,.015,.016,.0002)
    # Empty registration recess in the supplied vehicle art.
    reg=lambda u,v,t:(-5.986-t,-u,v)
    pad('Registration • rim',al,reg,0,.816,.549,.245,.026,.002,.009,.002,10)
    pad('Registration • recess',depth,reg,0,.816,.526,.224,.021,.007,.011,.0018,10)
    pad('Registration • blank',rubber,reg,0,.816,.51,.201,.012,.0095,.012,.001,8)
    for k in (-1,1):
        for z in (.743,.889):stud('Registration • studs',steel,reg,k*.145,z,.012,.0095)
    # Upper bolt-on fascia and four-digit fleet mark.
    cap=rr(0,2.714,2.027,.325,(.044,.018,.018,.044),12,60,6)
    trace('Number panel • gap',seam,rear,cap,.0004,.0021,8,True)
    trace('Number panel • edge',white,rear,outline(cap,.004),.0004,.0033,8,True)
    for u in (-.964,.964):
        for z in (2.599,2.827):stud('Number panel • fasteners',mid,rear,u,z,0,.006)
    word('Fleet • 8614',ink,rear,'8614',.727,2.704,.433,.168,.0028,'Bold',.003)
    for u in (-1.134,1.134,-.264,0,.264):
        marker(rear,u,2.812 if abs(u)>.5 else 2.9,.0007,.145,.066,abs(u)<.5,True,True)
    # Rear corner skirts bridge the step up to the big bumper.
    for s in (-1,1):
        ua=seq(1.081,1.2744,23)
        strip('Skirt returns',well,rear,[s*x for x in ua],.409,.647,-.006,-.044,steps=3)
        pad('Skirt caps',apron,side(s),-5.773,.491,.14,.298,.004,-.029,.0045,.002,4)
def cooling():
    part('Rear • cooling grille')
    u,v=0,2.011
    # Lower edge bows down slightly between the two lower corners.
    def F(x,z,d):return rear(x,z-.016*(1-sq(x))*(1-ramp(z,1.56,1.87)),d)
    # Deep shadow for the radiator, modelled comb below the extrusions.
    pad('Radiator • core',depth,F,0,v,2.035,1.059,.058,-.131,-.094,.008,8,44,5)
    for i in range(-41,42):
        x=i*.0225
        pad('Radiator • vertical fins',well,F,x,v,.005,.923,.0016,-.097,-.089,.001,2)
    for z in seq(1.588,2.452,24):
        pad('Radiator • horizontal fins',well,F,0,z,1.882,.005,.0015,-.092,-.088,.0008,2)
    band('Outer frame',rubber,F,0,v,2.015,1.022,.082,.046,-.091,.010,.005,10,48,12)
    band('Frame • moulding',hard,F,0,v,2.,1.009,.07,.032,-.046,.019,.006,10,50,9)
    band('Frame • inner lip',black,F,0,v,1.957,.966,.049,.021,-.079,.014,.0037,9,50,7)
    for x in (-.949,.949):
        for z in seq(1.632,2.395,5):stud('Frame • screws',steel,F,x,z,.018,.005)
    for x in seq(-.849,.849,7):
        for z in (1.532,2.489):stud('Frame • screws',steel,F,x,z,.018,.0048)
    for x in (-.596,-.137,.363,.74):
        box('Blade stays',rubber,(rear(x,v)[0]+.051,-x,v),(.054,.023,.941),.006)
    for i,z in enumerate(seq(1.632,2.402,8)):
        # Closed custom die profile. The shiny rolled nose is visible over
        # the deep matte face of each louvre.
        profile=[(-.084,.057),(-.064,.056),(-.006,.024),(.006,.018),(.009,.014),(.009,.006),(.006,-.003),(.002,-.006),(-.006,-.005),(-.059,.021),(-.078,.022)]
        xs=seq(-.969,.969,66)
        loft('Cooling blades',frame,[[F(x,z+dz,d) for d,dz in profile] for x in xs],cap=True)
        strip('Blade edges',steel,F,xs,z+.009,z+.016,.0094,None,False)
        trace('Rolled highlight',mid,F,[(x,z+.016) for x in xs],.008,.00155,8)
def tail_light(s):
    part(('Right' if s>0 else 'Left')+' • rear lamps')
    F=lambda u,z,d:rear(s*(1.058+(u-1.058)*.954),z,d*.764)
    # Full-length cast housing with a sloping shoulder, divided into the
    # red lamp column above and a round clear reversing light below.
    ps=chain([(1.058,.771),(1.056,1.064),(1.058,1.463),(1.058,1.631),(1.058,1.711),(1.099,1.752),(1.177,1.777),(1.209,1.787),(1.234,1.794),(1.246,1.791),(1.263,1.787),(1.265,1.765),(1.265,1.721),(1.265,1.405),(1.265,1.025),(1.265,.828),(1.265,.757),(1.228,.729),(1.163,.724),(1.098,.721),(1.058,.721),(1.058,.771)],10)
    def shell(name,M,contour,pairs):
        loft(name,M,[proj(F,outline(contour,a,b),d) for a,b,d in pairs],loop=True)
    shell('Backplate',rubber,ps,[(-.005,-.006,-.008),(-.006,-.007,.007),(-.003,-.003,.014),(.004,.004,.017),(.009,.008,.012),(.009,.009,-.008)])
    curved_fill('Cast silver body',dim,F,outline(ps,.003),.013,s<0,7)
    ps_red=chain([(1.069,.972),(1.066,1.167),(1.068,1.447),(1.068,1.645),(1.077,1.727),(1.13,1.752),(1.209,1.77),(1.236,1.779),(1.256,1.78),(1.257,1.75),(1.259,1.518),(1.258,1.203),(1.257,.976),(1.251,.945),(1.191,.935),(1.111,.935),(1.083,.936),(1.069,.946),(1.069,.972)],12)
    shell('Light • red sides',red,ps_red,[(0,0,.01),(-.001,-.001,.02),(.001,.002,.029),(.006,.009,.037),(.013,.019,.041),(.016,.022,.035),(.016,.021,.012)])
    def LT(u,z,d):return F(u,z,d+.007*(1-sq((u-1.162)/.1)))
    curved_fill('Reflex • red bed',red,LT,outline(ps_red,.005),.032,s<0,10)
    for i in range(7):
        z=.998+i*.103
        pad('Taillight • modules',red,LT,1.165,z,.143,.088,.017,.0325,.036,.0017,5,5,2)
        pad('Taillight • channels',red,LT,1.165,z,.134,.078,.013,.036,.0378,.00075,5,6,2)
        for u in (1.12,1.161,1.202):
            for dz in (-.021,.021):
                disk('LED • pockets',redref,LT,u,z+dz,.0134,.037,.042,14,.0022)
                disk('LED • lens',redlit,LT,u,z+dz,.0064,.041,.046,14,.0018)
                disk('LED • luminous centre',bulb,LT,u,z+dz,.0029,.046,.0468,10)
    for u in (1.092,1.238):
        trace('Light pipes',redref,LT,[(u,z) for z in seq(.967,1.687,15)],.039,.003,9)
    curved_fill('Moulded ruby glazing',lensred,LT,outline(ps_red,.008,.011),.051,s<0,12)
    shell('Glazing • red return',lensred,ps_red,[(.008,.011,.032),(.008,.011,.051),(.011,.014,.051),(.011,.014,.036)])
    # Clear lamp, with concentric reflector rings.
    p=rr(1.159,.836,.185,.201,(.043,.016,.016,.02),10,9,6)
    shell('Reversing lamp • bezel',bright,p,[(0,0,.009),(0,0,.026),(.005,.005,.034),(.011,.011,.028),(.014,.014,.01)])
    curved_fill('Reversing lamp • reflector',lamp,F,outline(p,.008),.021,s<0,7)
    louver_lens(F,1.154,.836,.0672,.021)
    curved_fill('Clear cover',covermat,F,outline(p,.008),.043,s<0,7)
log('rear')
rear_skin()
cooling()
for s in (-1,1):tail_light(s)

def roof_row(y):
    h=roofheight(y)
    xa=rear(-y,edge_back(y))[0]
    xb=tip(y,edge_front(y))
    # Long shallow panel with a gentle water-shedding camber. A short
    # rolled return at each cap blends into the face of the coach.
    def end(a,b,base,drop,t,front):
        c=mix(a,b,.61)
        e=b+(-1 if front else 1)*drop*(.46 if front else .14)
        x=a*(1-t)**3+3*c*t*(1-t)**2+3*e*t*t*(1-t)+b*t**3
        z=base-drop*(.16*3*t*t*(1-t)+t**3)
        return (x,y,z)
    return ([end(-5.50,xa,h,.045,t,False) for t in seq(1,0,26)[:-1]]
            +[(x,y,h) for x in seq(-5.50,5.338,66)]
            +[end(5.338,xb,h,.033,t,True) for t in seq(0,1,26)[1:]])
def roof():
    part('Roof • crown')
    ys=transverse(Y,.162,34,36)
    p=[roof_row(y) for y in ys]
    # A return at the side eaves carries the entire side destination band.
    rev=[[(x,y*.976,z-.041) for x,y,z in row] for row in p]
    grid('Compound roof shell',white,p,thick=rev)
    for s in (-1,1):
        part(pick(s)+' • cant rail')
        row=roof_row(s*Y)
        p=[];q=[]
        for t in (0,.08,.90,1):
            p.append([(x,y,mix(HEAD,z,t)) for x,y,z in row])
            q.append([(x,y-s*.055,mix(HEAD,z,t)) for x,y,z in row])
        grid('Header panels',white,p,thick=q)
        F=side(s)
        pad('Gutter • return',rubber,F,(AFT+FWD)*.5,HEAD+.001,FWD-AFT,.021,.007,-.008,.0007,.0035,6)
        pad('Gutter • top',white,F,(AFT+FWD)*.5,HEAD+.01,FWD-AFT,.017,.008,-.005,.008,.005,5)
        word('Fleet • 8614',ink,F,'8614',4.925,2.735,.401,.151,.0015,'Bold',.0045)
        for x in (-5.651,5.443):marker(F,x,2.727,.0005,.129,.058,False,True,True)
        for x in (-5.35,-2.37,.347,3.934,5.279):
            trace('Header joints',mid,F,[(x,HEAD+.017),(x,roofheight(Y)-.0005)],-.0004,.0011,8)
    part('Roof • crown')
    for x in (-5.35,-2.37,.347,3.934,5.279):
        tube('Panel joints',mid,[(x,y,roofheight(y)-.0004) for y in ys],.0011,8)
    for s in (-1,1):
        tube('Eaves • seams',white,[(x,s*1.089,roofheight(1.089)-.0011) for x in seq(-5.456,5.31,6)],.0037,12)
log('roof')
roof()

# One fibreglass package over the centre bays. The lid is physically cut
# around both fan scrolls so the pitch of each blade shows between wires.
HV=-.324
TOP=3.237
def rooftop():
    part('Climate pack • housing')
    X=HV
    pad('Plinth • gasket',rubber,plain,X,0,4.187,1.459,.242,2.964,3.008,.011,15,12,5)
    pad('Base flange',white,plain,X,0,4.223,1.52,.268,2.997,3.024,.012,16,12,5)
    pad('Base joint',mid,plain,X,0,4.21,1.508,.265,3.008,3.012,.0017,16,12,5)
    # The ends have a much longer runout than the sidewall roll.
    def profile(a):
        x=2.096-.763*(1-cos(a))-.077*sin(a)
        y=.750-.009*sin(a)-.161*(1.-cos(max(0.,(a-.538)*1.521)))
        h=3.015+(TOP-3.015)*sin(a)
        return x,y,.269-.119*(a/(pi/2)),h
    angles=seq(0,pi/2,33)
    def outline_at(a):
        x,y,r,z=profile(a)
        return proj(plain,rr(X,0,x*2,y*2,r,15,30,14),z)
    inn=rr(X,0,2.482,.994,.148,15,30,14)
    rings=[outline_at(a) for a in angles]
    rings+=[proj(plain,inn,TOP),proj(plain,inn,3.021)]
    loft('Aerodynamic cowling',white,rings,loop=True)
    # Service cover and fine shut line surrounding the fans.
    p=rr(X,0,2.499,1.008,.149,14,15,7)
    trace('Top service joint',mid,plain,p,TOP+.00024,.00158,8,True)
    trace('Top chamfer',white,plain,outline(p,.0036),TOP+.0004,.00138,8,True)
    for s in (-1,1):
        for fp in (-1,1):
            pts=[]
            for a in angles:
                bx,y,r,z=profile(a)
                # A fine split line at the end of each moulding.
                x=fp*(1.273-.196*(1-cos(a)) )
                pts.append((X+x,s*(y+.00035),z+.0003))
            tube('End cap joints',mid,pts,.00104,8)
        F=lambda x,z,d:(x,s*(.749-.009*(z-3.015)/(TOP-3.015)+d),z)
        # Three sections, five horizontal openings and a central expanded screen.
        pad('Side vent • ferrule',mid,F,X,3.091,1.973,.137,.016,-.009,.001,.0021,6)
        pad('Side vent • shadow',depth,F,X,3.091,1.946,.123,.007,.0006,.0022,.00065)
        band('Vent rim',white,F,X,3.091,1.98,.142,.009,.009,-.004,.0064,.0013,6)
        for k in range(4):
            h=3.088+.0252*(k-1.5)
            pad('Vent • white extrusions',white,F,X,h,1.953,.0064,.0026,.0018,.006,.0017,3)
        for k in (-1,1):
            pad('Vent • side braces',white,F,X+k*.217,3.091,.02,.134,.003,.002,.0071,.0017)
        for j in range(19):
            x=X+(j-9)*.0205
            pad('Vent • grille',al,F,x,3.091,.0028,.119,.001,.0025,.0048,.0008,2)
        for x in (X-1.274,X+1.274):
            stud('Bottom • dzus',mid,lambda u,z,d:(u,s*(.758+d),z),x,3.011,0,.0056)
    # The aft end also has a narrow set of horizontal intake slots.
    def trailing(y,z,d):
        a=math.asin(sat((z-3.015)/(TOP-3.015)))
        w,_,_,_=profile(a)
        return (X-w-d,-y,z)
    for z in (3.057,3.083,3.109):
        strip('Aft vent • slots',black,trailing,seq(-.42,.42,16),z-.0068,z+.0068,.0023,-.004,steps=5)
        for k in (-1,1):
            x=k*.209
            trace('Aft vent • fins',mid,trailing,[(x,z-.006),(x,z+.006)],.0024,.0021,7)
    pad('Fan plenum',well,plain,X,0,2.6,1.084,.118,3.017,3.104,.013,8,8,4)
    for s in (-1,1):
        x=X+s*.403
        rect=rr(X+s*.623,0,1.246,1.,(.148,.148,.0003,.0003) if s==1 else (.0003,.0003,.148,.148),16,32,26)
        inner=[]
        for a,b in rect:
            ang=atan2(b,a-x)
            inner.append((x+.32*cos(ang),.32*sin(ang)))
        # Evenly sampled ring follows the square hatch back to the smooth bore.
        ring('Access panel',white,plain,rect,inner,TOP-.018,TOP)
        fan(s,x)
        part('Climate pack • housing')
def fan(s,x):
    part('Climate pack • '+('forward' if s==1 else 'aft')+' fan')
    trim('Venturi',steel,plain,x,0,.308,.308,[(.014,3.111),(.015,3.232),(.013,3.237),(.007,3.238),(.003,3.235),(.002,3.226),(-.004,3.193),(-.003,3.125)],108)
    disk('Motor',frame,plain,x,0,.082,3.104,3.216,56,.0075)
    for i in range(9):
        a=i*(2*pi/9)
        # Radially twisted impeller with rounded leading and trailing corners.
        def prop(u,v,d):
            r=.068+.224*u-.016*sq(2*v-1)*u**6
            t=a-.46*sq(u)+((v-.5)*(.465+.295*(1-u)))
            z=3.171+(v-.5)*mix(.057,.029,u)+.01*sin(v*pi)+d
            return (x+r*cos(t),r*sin(t),z)
        patch('Impeller blades',rubber,prop,seq(0,1,16),seq(0,1,8),.0018,-.0021)
    for j,r in enumerate((.084,.116,.149,.181,.214,.246,.279,.309)):
        t=(3.239 if j<7 else 3.238)
        trace('Wire guard • concentric',steel,plain,ell(x,0,r,r,96),t,.0035 if j<7 else .0054,9,True)
    for j in range(6):
        a=(j/3+.0833)*pi
        c,q=cos(a),sin(a)
        rod('Guard • spokes',steel,(x+.072*c,.072*q,3.244),(x+.338*c,.338*q,3.244),.0047,12)
        u=x+.351*c;v=.351*q
        disk('Guard • mounting pads',mid,plain,u,v,.017,TOP-.001,TOP+.0037,20,.0014)
        stud('Guard • hex fasteners',steel,plain,u,v,TOP+.0036,.0084)
        tube('Guard • feet',steel,[(x+.323*c,.323*q,3.244),(x+.34*c,.34*q,3.244),(u,v,3.241)],.004,10,False,.008)
    disk('Guard • hub',frame,plain,x,0,.085,3.21,3.249,60,.004)
    disk('Guard • boss',well,plain,x,0,.073,3.247,3.251,58,.0018)
    trace('Guard • centre reveal',steel,plain,ell(x,0,.078,.078,64),3.249,.0015,8,True)
log('climate pack')
rooftop()

def underside():
    part('Undertray • closures')
    # Dark, shallow exterior shields between the two stringers. None of
    # the underside parts extend vertically into the passenger volume.
    down=lambda u,v,d:(u,-v,.253-d)
    for a,b in [(-4.875,-3.98),(-3.978,-2.721),(-2.719,-1.48),(-1.478,-.055),(-.053,1.19),(1.192,2.748),(2.75,4.475),(4.477,5.417)]:
        x=.5*(a+b);size=b-a-.013
        pad('Inspection shield',rubber,down,x,0,size,.697,.043,-.003,.013,.0045,6)
        band('Rolled flange',darkmetal,down,x,0,size-.015,.673,.034,.016,.011,.018,.002,5)
        for y in (-.286,.286):
            for u in (a+.068,b-.068):stud('Cowl fixings',steel,down,u,y,.014,.01)
        for y in (-.178,0,.178):
            pad('Shield stiffeners',hard,down,x,y,size-.221,.046,.022,.012,.024,.0056,6)
    for s in (-1,1):
        for a,b in ((-4.83, XR-.619),(XR+.619,XF-.619),(XF+.619,5.51)):
            for y in (.764,.802):
                rod('External conduits',well,(a,s*y,.236),(b,s*y,.236),.0135,14)
            for x in seq(a+.055,b-.055,max(1,int((b-a)/.6))):
                box('Conduit retainers',darkmetal,(x,s*.784,.237),(.024,.094,.035),.007)
            tube('Side floor extrusion',well,[(a,s*1.171,.244),(b,s*1.171,.244)],.019,14)
        for x in [-4.63,-2.68,-2.19,-1.155,-.321,.687,1.73,2.394,3.02,4.508,5.128]:
            box('Outrigger flange',well,(x,s*.838,.236),(.061,.739,.028),.0045)
            for y in (.529,1.11):
                disk('Outrigger bolts',darkmetal,down,x,s*y,.0115,.029,.037,6)
    # Rear apron and its accessible lower edge.
    box('Tail support',darkmetal,(-5.701,0,.257),(.277,1.793,.086),.019)
    for s in (-1,1):
        box('End buffer • foot',well,(-5.767,s*.644,.236),(.246,.206,.099),.021)
        for y in (.58,.702):
            disk('Tail fasteners',steel,lambda u,v,d:(-5.838-d,u,v),s*y,.276,.012,-.004,.005,6)
underside()

def finish():
    flush()
    # The lettering is fully meshed and the paint tile is embedded.
    assert not bpy.data.curves
    for font in list(bpy.data.fonts):
        bpy.data.fonts.remove(font,do_unlink=True)
    assert not bpy.data.fonts
    bpy.context.view_layer.update()
    bpy.context.preferences.filepaths.save_version=0
    for ob in coll.objects:ob.select_set(False)
    bpy.context.view_layer.objects.active=None
    scene.name='City coach • exterior'
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type!='VIEW_3D':continue
            space=area.spaces.active
            space.overlay.show_overlays=False
            space.shading.type='SOLID'
            space.shading.color_type='MATERIAL'
            space.shading.light='STUDIO'
            space.shading.show_cavity=True
            space.shading.cavity_type='WORLD'
            space.shading.curvature_ridge_factor=1.15
            space.lens=58.
            space.clip_start=.015
            space.clip_end=1000
            rd=space.region_3d
            rd.view_location=(.58,-.12,1.551)
            rd.view_distance=11.
            rd.view_rotation=V((-13.8,17.3,-5.05)).to_track_quat('-Z','Y')
            rd.view_perspective='PERSP'
    bpy.ops.file.pack_all()
    assert set(scene.objects)==set(coll.all_objects)
    assert all(o.type=='MESH' and len(o.data.polygons)>0 for o in scene.objects)
    assert all(i.packed_file for i in bpy.data.images if i.source=='FILE')
    log('geometry ready',len(scene.objects),'mesh objects',sum(len(o.data.loop_triangles) for o in scene.objects),'triangles')
    log('physical dimensions and mounting clearances')
    ext=[];body=[]
    for ob in scene.objects:
        p=np.asarray([tuple(ob.matrix_world@V(co)) for co in ob.bound_box])
        ext.extend(p)
        if not ob.name.startswith('Mirror •'):body.extend(p)
    ext=np.vstack(ext);body=np.vstack(body)
    assert abs(np.ptp(ext[:,0])-12.192)<.000002
    assert abs(np.ptp(body[:,1])-2.591)<.000002
    assert abs(np.max(ext[:,2])-3.251)<.000002
    assert np.min(ext[:,2])>0
    assert abs(abs(XF-XR)-7.214)<.000001
    log('saving packed master')
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT/'exterior.blend'),check_existing=False,compress=True,relative_remap=False)
    log('exporting exterior GLB')
    r=bpy.ops.export_scene.gltf(filepath=str(ROOT/'exterior.glb'),check_existing=False,
            export_format='GLB',use_active_scene=True,export_yup=True,
            export_hierarchy_full_collections=True,export_materials='EXPORT',
            export_texcoords=True,export_normals=True,export_cameras=False,
            export_lights=False,export_animations=False,export_morph=False,
            export_skins=False,export_extras=False)
    assert 'FINISHED' in r
    log('complete')
finish()
