"""Steiner 990 Turbo | panel buck and exterior brightwork.

Blender 4.2 LTS. Use -- OUTPUT for the packed master and transmission mesh,
or specify one or more view names for a Cycles proof. All dimensions in metres.
Geometry dependencies for the Blender interpreter: scipy, shapely, triangle.
"""
from pathlib import Path
import os,sys,math,functools,time
from math import pi,tau
import numpy as np
from numpy import sin,cos,exp,abs,sqrt
if os.environ.get('STEINER_PY_LIB'):
    sys.path.append(os.environ['STEINER_PY_LIB'])
from scipy.interpolate import CubicSpline,BSpline,PchipInterpolator
from scipy.optimize import root,brentq
from scipy.spatial import cKDTree
import shapely as sh
from shapely.geometry import Polygon,LineString,box
import triangle
try:
    import bpy
    from mathutils import Vector
except ImportError:
    bpy=None

if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
ROOT = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
ROOT.mkdir(parents=True, exist_ok=True)
WORK=ROOT/'exterior_work'
WORK.mkdir(exist_ok=True)
ARGS=['publish', *sys.argv[sys.argv.index('--')+2:]]
HI='publish' in ARGS or 'hi' in ARGS
FAST='buck' in ARGS
SPACING=.005 if HI else (.013 if FAST else .008)
T0=time.monotonic()
def log(*a): print('Studio %6.2fs |'%(time.monotonic()-T0),*a,flush=True)
np.set_printoptions(suppress=True,precision=5)
A=np.asarray
def arr(*args):return np.stack(np.broadcast_arrays(*args),axis=-1)
def parts(a):return np.moveaxis(a,-1,0)
def vlen(a):return np.linalg.norm(a,axis=-1)
def unit(a):return a/np.maximum(vlen(a)[...,None],1.e-15)
def dot(a,b):return np.sum(a*b,axis=-1)
def lerp(a,b,t):return a+(b-a)*t
def blend(a,b,t):return lerp(a,b,A(t)[...,None])
def clamp(t):return np.clip(t,0.,1.)
def sat(a,b,t):return clamp((t-a)/(b-a))
def smooth(a,b,t):
    q=sat(a,b,t)
    return q*q*(3-2*q)
def smoother(a,b,t):
    q=sat(a,b,t)
    return q*q*q*(10+q*(-15+6*q))
def bell(t,c,r):return exp(-((t-c)/r)**2)
def sgpow(x,p):return np.sign(x)*abs(x)**p
def seq(n,a=0.,b=1.,loop=False):return np.linspace(a,b,n if loop else n+1,endpoint=not loop)
def seg(p,q,n=1,tip=False):return np.linspace(p,q,n+int(tip),endpoint=tip)
def spline(table,fn=CubicSpline,**kw):
    a=np.array(table,float)
    return fn(a[:,0],a[:,1] if a.shape[1]==2 else a[:,1:],**kw)
def bez(points,t):
    a=[A(p) for p in points]
    while len(a)>1:a=[blend(p,q,t) for p,q in zip(a,a[1:])]
    return a[0]
def path(start,*pieces,n=20,closed=False):
    """Linked lines and tangent-controlled cubic spans."""
    out=[]
    p=start
    for k in pieces:
        if np.isscalar(k[0]): k=[k]
        pts=[p,*k]
        length=vlen(np.diff(A(pts),axis=0)).sum()
        m=max(2,int(length/n)+1) if n<1 else (1 if len(k)==1 else n)
        out.extend(bez(pts,seq(m,loop=True)))
        p=k[-1]
    if not closed or not np.allclose(p,start):out.append(p)
    return A(out)
def through(points,n,closed=False,alpha=.62):
    p=A(points)
    if closed:p=np.vstack([p,p[0]])
    t=np.r_[0,np.cumsum(vlen(np.diff(p,axis=0))**alpha)]
    return CubicSpline(t,p,bc_type='periodic' if closed else 'not-a-knot')(seq(n,0,t[-1],closed))
def resample(p,n,closed=False):
    p=A(p)
    if closed:p=np.vstack([p,p[0]])
    t=np.r_[0,np.cumsum(vlen(np.diff(p,axis=0)))]
    return arr(*(np.interp(seq(n,0,t[-1],closed),t,v) for v in parts(p)))
def rounded(cx,cy,w,h,r,n=10,ns=2):
    r=min(w*.49999,h*.49999,r)
    p=[]
    for i,(sx,sy) in enumerate([(1,1),(-1,1),(-1,-1),(1,-1)]):
        t=seq(n,pi*i*.5,pi*(i+1)*.5)
        p.append(arr(cx+sx*(w/2-r)+r*cos(t),cy+sy*(h/2-r)+r*sin(t)))
    return np.concatenate([np.vstack([a[:-1],seg(a[-1],b[0],ns)]) for a,b in zip(p,p[1:]+p[:1])])
def oval(cx,cy,rx,ry,n=96,pow=1.,tilt=0.):
    t=seq(n,0,tau,True)
    a=rx*sgpow(cos(t),pow)
    b=ry*sgpow(sin(t),pow)
    return arr(cx+a*cos(tilt)-b*sin(tilt),cy+b*cos(tilt)+a*sin(tilt))
def ccw(p):
    p=A(p)
    return p if sh.is_ccw(sh.LinearRing(p)) else p[::-1]
def inset(p,d):
    """Parallel curve, limited by local radius at a rolled corner.
    Give every edge some remaining length as the trim turns inward.
    Ramp that restriction along the arc so there are no collapsed mitres.
    """
    edge=np.roll(p,-1,0)-p
    span=vlen(edge)
    t=unit(edge)
    f=np.roll(t,1,0)
    n=(t+f)/np.maximum(1.+dot(f,t),.04)[:,None]
    shift=arr(-n[:,1],n[:,0])*A(d)[...,None]
    return safe_return(p,shift)
def safe_return(p,shift):
    if not np.any(shift):return p.copy()
    edge=np.roll(p,-1,0)-p
    span=vlen(edge)
    t=unit(edge)
    travel=np.maximum(0.,dot(t,shift))+np.maximum(0.,-dot(t,np.roll(shift,-1,0)))
    k=np.minimum(1.,.79*span/np.maximum(1e-12,travel))
    if np.all(k>=1.):return p+shift
    k=np.minimum(k,np.roll(k,1))
    lengths=np.r_[0.,np.cumsum(span)]
    a=lengths[:-1]
    limit=k.copy()
    for i in np.flatnonzero(k<1.):
        dist=abs(a-a[i])
        r=max(vlen(shift[i])*1.65,.0012)
        limit=np.minimum(limit,k[i]+(1.-k[i])*smooth(0,r,np.minimum(dist,lengths[-1]-dist)))
    return p+shift*limit[:,None]
def at(fun,uv):return fun(*parts(A(uv)))
def normal(fun,u,v,sg=1,e=.000012):
    u,v=np.broadcast_arrays(u,v)
    return sg*unit(np.cross(fun(u+e,v)-fun(u-e,v),fun(u,v+e)-fun(u,v-e)))
def off(fun,uv,d,sg=1):
    u,v=parts(A(uv))
    return fun(u,v)+A(d)[...,None]*normal(fun,u,v,sg)
def mat(name,color,metal=0.,rough=.35,coat=.0,emit=None,glass=None,spec=.5,grain=0.):
    m=bpy.data.materials.new('990 · '+name)
    m.use_nodes=True
    n=m.node_tree.nodes
    link=m.node_tree.links.new
    b=n.get('Principled BSDF')
    def put(socket,value):b.inputs[socket].default_value=value
    put('Base Color',(*color,1))
    put('Metallic',metal)
    put('Roughness',rough)
    put('Specular IOR Level',spec)
    put('Coat Weight',coat)
    put('Coat Roughness',.128 if grain else .082)
    m.diffuse_color=(*color,1)
    m.metallic=metal
    m.roughness=rough
    if emit:
        put('Emission Color',(*emit[:3],1))
        put('Emission Strength',emit[3])
    if grain:
        tex=n.new('ShaderNodeTexCoord')
        tex.location=(-1070,160)
        noise=n.new('ShaderNodeTexNoise')
        noise.location=(-860,150)
        noise.inputs['Scale'].default_value=grain
        noise.inputs['Detail'].default_value=2.
        link(tex.outputs['Object'],noise.inputs['Vector'])
        bump=n.new('ShaderNodeBump')
        bump.location=(-510,-70)
        bump.inputs['Strength'].default_value=.173
        bump.inputs['Distance'].default_value=.000079
        link(noise.outputs['Fac'],bump.inputs['Height'])
        link(bump.outputs[0],b.inputs['Normal'])
    if glass is not None:
        put('Alpha',glass)
        m.diffuse_color=(*color,glass)
        m.surface_render_method='BLENDED'
        m.use_transparency_overlap=True
    return m
def palette():
    global paint,lip,black,gasket,lacquer,carbon,deep,alloy,chrome,titanium,smoke,glass,canopy,roof,optic,led,pearl,ruby,tail,red,amber,honey,bronze,gold,enamel,mirror,lining
    paint=mat('Polar silver | aluminium flake',(.482,.499,.558),.733,.249,.466,grain=1670.)
    lip=mat('Folded edge | silver',(.364,.392,.465),.72,.31,.38)
    black=mat('Satin black | aero',(.012,.013,.016),.19,.355,.09)
    gasket=mat('EPDM | graphite',(.005,.0055,.007),0,.455,spec=.32)
    lacquer=mat('Piano black',(.004,.0046,.006),.25,.156,.36)
    carbon=mat('Intake | gunmetal',(.025,.027,.031),.68,.32,.09)
    deep=mat('Recess | shadow',(.0016,.0019,.0024),0,.59,spec=.12)
    alloy=mat('Bright aluminium',(.7,.73,.78),.87,.241,.28)
    chrome=mat('Polished brightwork',(.807,.834,.858),.98,.124,.18)
    titanium=mat('Black chrome',(.105,.111,.12),.94,.202,.17)
    smoke=mat('Smoked reflector',(.042,.046,.055),.49,.238,.44)
    glass=mat('Solar | windscreen',(.007,.008,.01),.04,.17,.0,glass=.68,spec=.225)
    canopy=mat('Solar | privacy',(.005,.006,.008),.075,.167,.05,glass=.84,spec=.25)
    roof=mat('Solar | panoramic',(.004,.005,.007),.15,.162,.09,glass=.94,spec=.25)
    optic=mat('Clear optical cover',(.13,.154,.19),.0,.098,.36,glass=.128)
    led=mat('Matrix | daylight',(.896,.94,1.),.16,.176,.29,emit=(.92,.967,1.,4.1))
    pearl=mat('Opal | diffuser',(.408,.429,.474),.31,.213,.29,emit=(.91,.958,1.,.23))
    ruby=mat('Garnet | optical',(.164,.00015,.003),.36,.236,.11,emit=(.38,.0001,.009,.087),spec=.28)
    tail=mat('Carmine | light guide',(.68,.0004,.02),.16,.16,.13,emit=(1.,.00012,.052,2.3),spec=.22)
    red=mat('Carmine | facets',(.34,.00024,.008),.38,.235,.1,emit=(.79,.0001,.028,.45),spec=.24)
    amber=mat('Amber | reflector',(.356,.067,.0002),.29,.247,.046,emit=(.91,.176,.0001,.48),spec=.106)
    honey=mat('Amber | pin optics',(.952,.395,.0001),.23,.222,.1,emit=(1.,.473,.0001,2.14),spec=.19)
    bronze=mat('Shield | shadow gold',(.331,.183,.062),.82,.253,.31)
    gold=mat('Shield | pale gold',(.86,.589,.262),.88,.184,.35)
    enamel=mat('Shield | obsidian',(.014,.009,.005),.41,.175,.38)
    mirror=mat('Aspheric | silver',(.685,.735,.79),1.,.046,.12)
    lining=mat('Wheelhouse | felt',(.008,.009,.012),0.,.73,spec=.22,grain=1300)

def solar_coating(material,opacity,inside,ref):
    # A thin, optically flat screen. Preserve a straight-through image on
    # both sides, including at grazing angles. Keep the PBR output for glTF.
    graph=material.node_tree
    n=graph.nodes
    link=graph.links.new
    def node(kind,x,y):
        d=n.new('ShaderNode'+kind)
        d.location=x,y
        return d
    o=node('OutputMaterial',700,-430)
    o.target='CYCLES'
    source=node('NewGeometry',-940,-410)
    d=node('VectorMath',-680,-360);d.operation='DOT_PRODUCT'
    link(source.outputs['Normal'],d.inputs[0]);link(source.outputs['Incoming'],d.inputs[1])
    ad=node('Math',-460,-355);ad.operation='ABSOLUTE';link(d.outputs['Value'],ad.inputs[0])
    fade=node('MapRange',-245,-375)
    for i,val in enumerate([.04,.8,ref*2.4,ref]):fade.inputs[i+1].default_value=val
    link(ad.outputs[0],fade.inputs[0])
    tint=node('MixRGB',-372,-725)
    tint.inputs[1].default_value=(opacity*.94,opacity*.973,opacity,1.)
    tint.inputs[2].default_value=(inside*.964,inside*.994,inside,1.)
    # A camera inside can see out of its first window. A second pane
    # viewed through the shell receives the exterior solar transmission.
    path=node('LightPath',-1004,-841)
    front=node('Math',-812,-752);front.operation='LESS_THAN'
    link(path.outputs['Transparent Depth'],front.inputs[0]);front.inputs[1].default_value=.5
    inside_view=node('Math',-607,-755);inside_view.operation='MULTIPLY'
    link(front.outputs[0],inside_view.inputs[0]);link(source.outputs['Backfacing'],inside_view.inputs[1])
    link(inside_view.outputs[0],tint.inputs[0])
    clear=node('BsdfTransparent',-20,-633);link(tint.outputs[0],clear.inputs[0])
    shine=node('BsdfAnisotropic',-8,-822)
    shine.inputs['Color'].default_value=(.94,.966,1.,1.)
    shine.inputs['Roughness'].default_value=.12
    mix=node('AddShader',339,-490)
    link(fade.outputs[0],shine.inputs['Color']);link(clear.outputs[0],mix.inputs[0]);link(shine.outputs[0],mix.inputs[1])
    link(mix.outputs[0],o.inputs[0])

def reset():
    global ext,scn
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scn=bpy.context.scene
    scn.name='Steiner 990 Turbo'
    scn.unit_settings.system='METRIC'
    scn.unit_settings.length_unit='METERS'
    scn.unit_settings.scale_length=1.
    ext=bpy.data.collections.new('Exterior')
    scn.collection.children.link(ext)
    scn.render.engine='CYCLES'
    cp=bpy.context.preferences.addons['cycles'].preferences
    cp.compute_device_type='OPTIX'
    cp.refresh_devices()
    for d in cp.devices:d.use=(d.type=='OPTIX')
    scn.cycles.device='GPU'
    log('Cycles',[(d.type,d.name) for d in cp.devices if d.use])
    bpy.context.preferences.filepaths.save_version=0
    palette()
    if 'pbr' not in ARGS:
        solar_coating(glass,.178,.81,.004)
        solar_coating(canopy,.111,.585,.0045)
        solar_coating(roof,.043,.255,.0053)
        solar_coating(optic,.946,.937,.009)
def faces_grid(n,m,loop=False,across=False):
    x=np.arange(n*m,dtype=np.int32).reshape(n,m)
    if loop:x=np.hstack([x,x[:,:1]])
    if across:x=np.vstack([x,x[:1]])
    return arr(x[:-1,:-1],x[:-1,1:],x[1:,1:],x[1:,:-1]).reshape(-1,4)
def obj(name,pts,faces,material,side=0,reverse=False,shade=True,normals=None,mi=None,uvs=None):
    pts=A(pts).reshape(-1,3)
    faces=A(faces,dtype=np.int32)
    if not len(faces):return
    if not np.isfinite(pts).all():raise ValueError(name)
    if side==2:
        return [obj(name,pts,faces,material,k,reverse,shade,normals,mi,uvs) for k in [1,-1]]
    if side:
        name+=('.L' if side>0 else '.R')
    if side<0:
        pts=pts*[1,-1,1]
        if normals is not None:normals=A(normals)*[1,-1,1]
        reverse=not reverse
    if reverse:faces=faces[:,::-1]
    mesh=bpy.data.meshes.new(name)
    mesh.vertices.add(len(pts))
    mesh.vertices.foreach_set('co',np.ascontiguousarray(pts,dtype=np.float32).ravel())
    mesh.loops.add(faces.size)
    mesh.loops.foreach_set('vertex_index',np.ascontiguousarray(faces).ravel())
    mesh.polygons.add(len(faces))
    mesh.polygons.foreach_set('loop_start',np.arange(0,faces.size,faces.shape[1],dtype=np.int32))
    if shade:mesh.polygons.foreach_set('use_smooth',np.ones(len(faces),bool))
    for m in material if isinstance(material,(tuple,list)) else [material]:mesh.materials.append(m)
    if mi is not None:mesh.polygons.foreach_set('material_index',np.ascontiguousarray(mi,dtype=np.int32).ravel())
    mesh.update(calc_edges=True)
    if uvs is not None:
        uv=mesh.uv_layers.new(name='Artwork')
        uv.data.foreach_set('uv',np.ascontiguousarray(A(uvs).reshape(-1,2)[faces],dtype=np.float32).ravel())
    if normals is not None:
        mesh.normals_split_custom_set_from_vertices(np.ascontiguousarray(normals,dtype=np.float32).reshape(-1,3))
    ob=bpy.data.objects.new(name,mesh)
    ext.objects.link(ob)
    return ob
def grid(name,points,material,side=0,rev=False,loop=False,across=False,colors=None,**kwargs):
    p=A(points)
    n,m,_=p.shape
    f=faces_grid(n,m,loop,across)
    mi=np.repeat(colors,m if loop else m-1) if colors is not None else kwargs.pop('mi',None)
    return obj(name,p,f,material,side,rev,mi=mi,**kwargs)
def patch(name,fun,u,v,material,side=0,rev=False,norm=True,**kwargs):
    x,y=np.meshgrid(u,v)
    return grid(name,fun(x,y),material,side,rev,normals=normal(fun,x,y,-1 if rev else 1) if norm else None,**kwargs)
def sweep_points(line,rad,n=10,loop=False,axis=None,ry=None):
    p=A(line)
    tang=unit(np.roll(p,-1,0)-np.roll(p,1,0) if loop else np.gradient(p,axis=0))
    if axis is None:
        axis=np.eye(3)[np.argmin(np.max(abs(tang),axis=0))]
    b=unit(np.cross(tang,axis))
    a=np.cross(b,tang)
    ang=seq(n,0,tau,True)[None,:]
    return p[:,None,:]+a[:,None,:]*(A(rad)[...,None]*cos(ang))[...,None]+b[:,None,:]*(A(rad if ry is None else ry)[...,None]*sin(ang))[...,None]
def tube(name,line,rad,material,side=0,n=10,loop=False,axis=None,ry=None):
    pt=sweep_points(line,rad,n,loop,axis,ry)
    return grid(name,pt,material,side,loop=True,across=loop)
def bundles(name,lines,rad,material,side=0,n=8,axis=None,ry=None,loop=False):
    pts=[];faces=[];i=0
    for line in lines:
        pt=sweep_points(line,rad,n,loop,axis,ry)
        pts.append(pt.reshape(-1,3))
        faces.append(faces_grid(len(line),n,True,loop)+i)
        i+=pt.size//3
    return obj(name,np.concatenate(pts),np.concatenate(faces),material,side)
def parts_polygon(poly):
    if poly.geom_type=='Polygon':
        if not poly.is_empty and poly.area>1e-11:yield poly
    elif hasattr(poly,'geoms'):
        for a in poly.geoms:yield from parts_polygon(a)
def triangulate(poly,step=SPACING,extra=None,scale=(1.,1.),refine=True):
    """Constrained tessellation in design coordinates, preserving all aperture edges."""
    vertices=[];faces=[];i=0
    sc=A(scale)
    if not poly.is_valid:poly=sh.make_valid(poly)
    for g in parts_polygon(poly):
        if step: g=sh.segmentize(g,step*.91)
        p=[];se=[];h=[];nv=0
        for k,r in enumerate([g.exterior,*g.interiors]):
            q=A(r.coords)[:-1]
            ids=vlen(q-np.roll(q,1,axis=0))>2e-8
            q=q[ids]
            if len(q)<3:continue
            if k:h.append(Polygon(q).representative_point().coords[0])
            p.append(q)
            t=nv+np.arange(len(q))
            se.append(arr(t,np.roll(t,-1)))
            nv+=len(q)
        pts=np.concatenate(p)
        inp={'vertices':pts*sc,'segments':np.concatenate(se)}
        if h:inp['holes']=A(h)*sc
        if extra is not None and len(extra):
            e=A(extra)
            e=e[sh.contains_xy(g,e[:,0],e[:,1])]
            if len(e):
                tree=cKDTree(pts*sc)
                e=e[tree.query(e*sc)[0]>.00018]
                if len(e):inp['vertices']=np.concatenate([inp['vertices'],e*sc])
        opt='pQY'
        if step and refine:opt+='q26a%.10f'%(step*step*.405)
        r=triangle.triangulate(inp,opt)
        if 'triangles' not in r:raise ValueError(('empty triangulation',g.bounds))
        t=r['triangles']
        q=r['vertices']/sc
        area=.5*abs(np.cross(q[t[:,1]]-q[t[:,0]],q[t[:,2]]-q[t[:,0]])).sum()
        if abs(area-g.area)>max(1e-9,g.area*1.e-6):
            raise ValueError(('coverage error',g.bounds,g.area,area))
        vertices.append(q)
        faces.append(i+r['triangles'])
        i+=len(r['vertices'])
    return np.concatenate(vertices),np.concatenate(faces)
def panel(name,fun,poly,material,side=0,sg=1,step=SPACING,extra=None,scale=(1.,1.),norm=True,uvfun=None):
    p,f=triangulate(poly,step,extra,scale)
    v=at(fun,p)
    ns=normal(fun,*parts(p),sg) if norm else None
    return obj(name,v,f,material,side,sg<0,normals=ns,uvs=uvfun(p) if uvfun else None)
def rings(name,fun,contour,profile,material,side=0,sg=1,colors=None,closed=True):
    """2D section in (toward opening, outside) along CCW cut."""
    p=ccw(contour) if closed else contour
    points=[off(fun,inset(p,d) if closed else offset_open(p,d),z,sg) for d,z in profile]
    return grid(name,points,material,side,sg<0,loop=closed,colors=colors)
def offset_open(p,d):
    t=unit(np.gradient(p,axis=0))
    return p+arr(-t[:,1],t[:,0])*A(d)[...,None]
def medallion(name,fun,loop,m,side=0,sg=1,z=0,bevel=.001,depth=.002,spacing=.005):
    p=ccw(loop)
    d=bevel
    rings(name+' | bevel',fun,p,[(0,z-depth),(0,z-d),(.29*d,z-.29*d),(d,z)],m,side,sg)
    def f(u,v):return fun(u,v)+z*normal(fun,u,v,sg) if z else fun(u,v)
    return panel(name,f,Polygon(inset(p,d)),m,side,sg,spacing)
def invert(fun,xy,guess,axes=(0,2),tol=.000012,limit=32):
    xy=A(xy)
    p=np.broadcast_to(guess,xy.shape).copy().astype(float)
    for _ in range(limit):
        q=at(fun,p)[...,axes]
        d=xy-q
        if np.max(abs(d))<tol:break
        a=(at(fun,p+[.00001,0])[...,axes]-q)*1.e5
        b=(at(fun,p+[0,.00001])[...,axes]-q)*1.e5
        det=a[...,0]*b[...,1]-a[...,1]*b[...,0]
        du=(b[...,1]*d[...,0]-b[...,0]*d[...,1])/det
        dv=(a[...,0]*d[...,1]-a[...,1]*d[...,0])/det
        p+=np.clip(arr(du,dv),-.14,.14)
    err=vlen(at(fun,p)[...,axes]-xy)
    if np.max(err)>tol*2:
        i=err.argmax()
        raise ValueError(('inverse',fun.__name__,np.max(err),xy.reshape(-1,2)[i],p.reshape(-1,2)[i]))
    return p


# ---- The side master. Each longitudinal rail carries a particular part
# of the transverse shoulder. The terminal sections turn into the fascias.
UF,UR=2.166,-2.115
WF,WR=1.225,-1.225
WELLS={1:(WF,.343,.395,.378,.914),-1:(WR,.361,.412,.396,.94795)}
WAIST=spline([(-2.28,.867),(-1.83,.921),(-1.52,.942),(-1.25,.946),(-.97,.938),(-.72,.917),(-.41,.894),(-.075,.885),(.38,.883),(.694,.888),(.965,.899),(1.245,.905),(1.51,.902),(1.72,.887),(1.98,.79)])
# x station, centre crown, transverse control points A through F, x at lower wall.
STATIONS=[
(UR,.798,(-2.086,.527,.792),(-2.074,.637,.791),(-1.998,.739,.787),(-1.902,.830,.783),(-1.748,.909,.778),(-1.555,.945,.742),-1.292),
(-1.986,.848,(-1.964,.503,.846),(-1.941,.625,.846),(-1.897,.724,.855),(-1.804,.833,.853),(-1.662,.919,.821),(-1.498,.942,.769),-1.265),
(-1.82,.920,(-1.81,.504,.899),(-1.793,.615,.902),(-1.75,.73,.924),(-1.672,.84,.915),(-1.553,.916,.861),(-1.428,.944,.777),-1.23),
(-1.58,.982,(-1.579,.565,.93),(-1.574,.653,.938),(-1.54,.758,.956),(-1.488,.863,.933),(-1.408,.927,.873),(-1.317,.948,.778),-1.16),
(-1.29,.991,(-1.29,.655,.953),(-1.288,.72,.954),(-1.27,.793,.968),(-1.238,.875,.944),(-1.183,.929,.877),(-1.129,.946,.779),-1.035),
(-1.02,.984,(-1.02,.711,.94),(-1.019,.758,.944),(-1.014,.825,.95),(-.997,.892,.91),(-.966,.927,.856),(-.91,.929,.763),-.864),
(-.765,.972,(-.765,.741,.923),(-.764,.782,.924),(-.762,.834,.918),(-.752,.88,.879),(-.735,.904,.836),(-.707,.906,.755),-.693),
(-.485,.954,(-.485,.756,.91),(-.485,.788,.906),(-.485,.831,.89),(-.48,.865,.854),(-.476,.885,.81),(-.468,.892,.736),-.465),
(-.08,.941,(-.08,.761,.9),(-.08,.794,.895),(-.08,.825,.874),(-.08,.852,.841),(-.08,.872,.802),(-.08,.883,.727),-.08),
(.34,.925,(.34,.756,.895),(.34,.789,.89),(.34,.82,.87),(.34,.851,.838),(.34,.871,.79),(.34,.88,.724),.34),
(.698,.91,(.698,.72,.893),(.698,.763,.89),(.698,.809,.877),(.695,.853,.837),(.688,.881,.783),(.681,.89,.708),.675),
(1.016,.902,(1.016,.665,.887),(1.015,.713,.892),(1.009,.784,.895),(.996,.851,.863),(.97,.891,.798),(.945,.902,.712),.919),
(1.31,.886,(1.306,.603,.868),(1.299,.664,.885),(1.279,.745,.909),(1.249,.835,.885),(1.211,.891,.814),(1.154,.909,.712),1.102),
(1.58,.824,(1.567,.535,.815),(1.552,.605,.842),(1.515,.715,.895),(1.464,.827,.876),(1.392,.887,.802),(1.313,.91,.701),1.218),
(1.82,.754,(1.798,.468,.744),(1.772,.557,.764),(1.722,.688,.837),(1.65,.803,.814),(1.542,.878,.756),(1.433,.906,.688),1.299),
(2.012,.666,(1.982,.408,.663),(1.959,.512,.668),(1.89,.665,.709),(1.787,.79,.708),(1.655,.867,.679),(1.502,.902,.648),1.343),
(UF,.573,(2.131,.357,.572),(2.108,.471,.575),(2.027,.643,.577),(1.922,.78,.582),(1.768,.864,.589),(1.588,.898,.606),1.375)
]
def section(row):
    u,c,a,b,d,e,f,g,x=row
    y=WAIST(x)
    hf=smooth(.57,1.32,x)
    hr=smooth(-.52,-1.23,x)
    hip=hf+hr
    return [
        a,b,d,e,f,g,
        (x,y+.002,.615+.023*hr),
        (x,y+.006*hip,.454),
        (x,y-.025+.016*hip,.336),
        (x,y-.04+.032*hip,.282),
        (x,y-.039+.032*hip,.254),
        (x,y-.017+.018*hip,.241),
        (x,y+.001+.001*hip,.221),
        (x,y+.008,.206),
        (x,y+.009,.18),
        (x,y+.012,.15),
        (x,y+.003,.116),
        (x,y-.035,.11)]
XST=A([r[0] for r in STATIONS])
CENTER=CubicSpline(XST,[r[1] for r in STATIONS])
RAILS=CubicSpline(XST,[section(r) for r in STATIONS])
FOOT=CubicSpline(XST,[r[2] for r in STATIONS])
SIDEK=[0]*4+[.052,.108,.165,.231,.316,.429,.565,.66,.70,.728,.75,.772,.805,.841]+[.861]*4
SEC=BSpline(SIDEK,np.eye(18),3)
def cross(u,v):
    u,v=np.broadcast_arrays(u,v)
    return np.einsum('...ij,...i->...j',RAILS(u),SEC(v),optimize=False)
def ellipse_r(x,z,k):
    cx,cz,rx,rz,t=WELLS[k]
    dz=z-cz
    dx=(x-cx)
    r=sqrt(dx**2+(np.maximum(dz,0.)*(rx/rz))**2)-rx
    return r+np.minimum(dz,0.)**2*.24
def flare(pt):
    x,y,z=parts(pt)
    for k in [1,-1]:
        cx,cz,rx,rz,t=WELLS[k]
        r=ellipse_r(x,z,k)
        mask=smooth(.79,.861,y)*smooth(.15,.045,r)
        f=t-.015*smooth(.34,.1,z)-.009*smooth(.05,.38,abs(x-cx))
        # Shallow turned flange, then a distinct wash into the stamping.
        high=.0038 if k==1 else .0025
        # A narrow planar facet, with a soft 2 mm turnover at its crest.
        lipdist=.0355-r
        plane=-.199*.5*(lipdist+sqrt(lipdist*lipdist+.0024**2))
        ridge=high*smoother(.122,.034,r)+plane
        target=f+ridge
        y=lerp(y,target,mask*(.994-.62*smoother(.026,.119,r)))
    return arr(x,y,z)

# The upper skirt follows the bodyside, with a crisp edge above the
# slender lower blade. The lower plane softens near the wheel returns.
SILL=spline([(.098,-.058),(.110,-.037),(.117,-.017),(.128,-.001),
             (.138,.0035),(.142,.0037),(.147,.0014),(.158,-.0076),
             (.169,-.0112),(.178,-.0093),(.195,-.0034),(.213,-.0014),
             (.219,-.0014),(.229,-.0066),(.248,-.0225),(.262,-.026),
             (.286,-.0259),(.338,-.0185),(.423,-.0038),(.486,-.001),
             (.54,0.)])


STERN_CURVE=spline([(0.,0.),(.064,0.),(.10,0.),(.12,.00026),(.14,.00145),
    (.16,.00395),(.18,.00883),(.2,.01617),(.22,.02558),(.24,.0366),
    (.26,.04765),(.28,.0576),(.30,.0643),(.323,.0658),(.369,.0559),
    (.415,.0304),(.474,.0042),(.515,0.),(.562,0.),(.65,0.),(.861,0.)])

def body_base(u,v):
    pt=cross(u,v)
    x,y,z=parts(pt)
    # shoulder highlight and the soft return above the sill
    belt=.70-.019*x
    mag=.0048*smooth(-.99,-.46,x)*smooth(1.14,.556,x)
    y=y+mag*(bell(z,belt+.014,.062)-.36*bell(z,belt-.055,.087))
    # A tucked kick at the forward foot of the charge-air scoop.
    run=smoother(-.849,-.689,x)*smoother(-.489,-.672,x)
    y+=run*(.0035*bell(z,.545-.022*(x+.65),.022)-.0026*bell(z,.583,.041))
    if np.any(z<.51):
        # Allow the shoulder to rise back into the rear quarter without
        # closing the silver highlight abruptly at either end.
        w=smoother(.879,.607,x)*smoother(-.846,-.417,x)
        dy=SILL(np.clip(z+.008*x*smooth(.235,.18,z),.105,.53))
        target=WAIST(x)-.001+w*dy+(1-w)*(.003-.013*smooth(.357,.155,z))
        y=lerp(y,target,smooth(.506,.397,z))
    z=z+STERN_CURVE(v)*smoother(-1.562,UR,u)*smooth(.535,.454,v)*smooth(.072,.128,v)
    return arr(x,y,z)

def lamp_coordinates(p):
    x,y,z=parts(p)
    s=.65*(z-.735)-.35*(x-1.781)
    b=(s-.01995*(y-.685)/.132)/(.1516-.01995*.004/.132)
    a=(y-.685-.004*b)/.132
    return a,b
def light_fair(p,u,w):
    a,b=lamp_coordinates(p)
    r=sqrt(a*a+b*b)
    d=(.735+.132*b-p[...,2])*.39*smoother(1.53,.927,r)*smooth(UF,UF-.047,u)*smooth(.003,.018,w)*smooth(1.405,1.56,u)*smooth(.213,.155,w)
    return p+arr(d*.65/.35,0,d)


# Section through the sculpted support beneath the rear airfoil. Its base
# blends right into the cover and the two end webs roll into the shoulder.
COVER_CURVE=A([
    (-2.115,-2.115,.798),(-2.108,-2.114,.806),(-2.099,-2.111,.817),
    (-2.092,-2.105,.823),(-2.064,-2.066,.836),(-2.038,-2.021,.845),
    (-2.027,-2.005,.850),(-2.021,-1.999,.856),(-2.014,-1.998,.863),
    (-2.004,-2.004,.876),(-1.977,-2.032,.906),(-1.959,-2.053,.922),
    (-1.949,-2.06,.932),(-1.941,-2.062,.945),(-1.935,-2.058,.951),
    (-1.922,-2.018,.952),(-1.903,-1.929,.938),(-1.881,-1.873,.924),
    (-1.858,-1.855,.908),(-1.848,-1.848,CENTER(-1.848))])
cu,cx,cz=parts(COVER_CURVE)
COVER=CubicSpline(cu,arr(cx-cu,cz-CENTER(cu)),bc_type=('not-a-knot',((1),np.zeros(2))))
def support(p,u):
    if np.all(u>-1.848):return p
    x,y,z=parts(p)
    a=abs(y)
    dx,dz=parts(COVER(np.minimum(-1.848,u)))
    q=smoother(.692,.466,a)
    rounded_end=smoother(.692,.466,a)
    w=smoother(-2.111,-1.973,u)*smoother(-1.864,-1.944,u)
    return arr(x+dx*q+(.016*w*q)*(a/.54)**2,
               y,z+dz*q-.0045*w*rounded_end*(a/.54)**2)

def body(u,v):
    p=light_fair(flare(body_base(u,v)),u,v)
    if np.any(u<-1.842):
        x,y,z=parts(p)
        rx,ry,rz=parts(FOOT(u))
        w=(y/ry)**2
        ref=arr(lerp(u,rx,w),y,lerp(CENTER(u),rz,w))
        p=blend(p,ref,smoother(.027,.0,v)*smoother(-1.842,-1.934,u)*smoother(UR,-2.069,u))
    return support(p,u)
def body_uv(xz,seed=None):
    x,z=parts(xz)
    if seed is None:seed=arr(x+np.sign(x)*np.maximum(0,abs(x)-.55)*.42,np.maximum(.01,1.02-z))
    return invert(body,xz,seed)
def deck(u,t):
    """Central sheet from spine (t=0) to rail A (t=1)."""
    x,y,z=parts(FOOT(u))
    y=y*t
    x=lerp(u,x,t*t)
    z=lerp(CENTER(u),z,t*t)
    # twin tapered swages in the bonnet
    r=abs(y)-(.362-.14*(x-1.005))
    m=smoother(.814,1.143,x)*smoother(2.079,1.679,x)*smoother(.0,.131,u-1.045+.347*abs(t)**2.42)
    breakline=.5*(r+sqrt(r*r+.0028**2))
    z+=m*(.0097*bell(r,.0,.171)-.216*breakline*bell(r,.0,.119))*smoother(1,.85,abs(t))
    return support(arr(x,y,z),u)
def top(u,w):
    u,w=np.broadcast_arrays(u,w)
    if np.all(w>=0.):return body(u,w)
    if np.all(w<=0.):return deck(u,1+w/.68)
    p=np.empty(u.shape+(3,))
    m=w>=0.
    p[m]=body(u[m],w[m])
    p[~m]=deck(u[~m],1+w[~m]/.68)
    return p
def side_xz(x,z):
    uv=body_uv(arr(x,z))
    return at(body,uv)
def sample_end(k):
    u=UF if k==1 else UR
    t=np.r_[seq(1000,-.68,0)[:-1],seq(1800,0,.483)]
    p=top(u,t)
    h=np.r_[0,np.cumsum(vlen(np.diff(p,axis=0)))]
    return u,h,t
ENDS={k:sample_end(k) for k in [1,-1]}
def shoulder_end(k,s):
    u,h,t=ENDS[k]
    w=PchipInterpolator(h,t)(s)
    return top(u,w)


# ---- Fascia templates lofted around the ends. s is distance along the panel
# shut line, h is the design height at centre. Here and below y is positive
# on the left buck. The other pressing is reflected when assembled.
ZA={1:.573,-1:.798}
ZB={1:.113,-1:.123}
def seam_cache(k):
    u,h,t=ENDS[k]
    end=brentq(lambda v:ellipse_r(*body(u,v)[[0,2]],k),.12,.35)
    s_end=brentq(lambda s:CubicSpline(h,t)(s)-end,0,h[-1])
    s=seq(1000,0,s_end+.025)
    p=shoulder_end(k,s)
    return end,s_end,CubicSpline(np.r_[-s[:0:-1],s],np.vstack([p[:0:-1]*[1,-1,1],p]))
SEAM={k:seam_cache(k) for k in [1,-1]}
FP=spline([
(.104,.061),(.113,.075),(.125,.099),(.143,.112),(.151,.12),(.16,.135),(.168,.14),
(.174,.138),(.186,.126),(.196,.12),(.219,.117),(.272,.12),(.355,.129),(.397,.132),
(.417,.131),(.438,.126),(.465,.113),(.493,.092),(.53,.054),(.573,0.)])
RP=spline([
(.116,.013),(.123,.022),(.14,.045),(.151,.058),(.161,.063),(.18,.061),(.25,.073),
(.315,.086),(.352,.095),(.381,.102),(.423,.1065),(.50,.1136),(.553,.114),
(.585,.110),(.60,.104),(.611,.094),(.638,.067),(.669,.034),(.688,.014),(.7,.010),(.733,.004),(.764,.003),(.777,.0045),(.783,.0065),(.789,.0055),(.798,0)])
def bumper(k,s,h,apply=True):
    a=abs(s)
    xt,yt,zt=parts(SEAM[k][2](s))
    if k==1:
        q=smooth(.37,1.21,a)
        r=smooth(.45,1.02,a)
        p=smooth(.573,.184,h)
        # Distribute the projection around the nose and the leading corners.
        offx=FP(h)*(1-.82*q)+.044*r*smooth(.55,.31,h)
        offy=(.041*(1-smooth(.874,1.187,a))+.011)*smooth(.358,.885,a)*smooth(.573,.398,h)
        offy+=.01*smooth(.539,.887,a)*smooth(.259,.149,h)
        offy-=.026*r*smooth(.17,.11,h)
        offx-=.077*r*smooth(.164,.11,h)
        offx-=.013*smooth(.30,.55,a)*smooth(1.17,.91,a)*bell(h,.38,.13)
        x=xt+offx
        y=yt+np.sign(s)*offy
        z=h+(zt-.573)*smooth(.085,.573,h)+.003*(1-r)*smooth(.185,.113,h)
    else:
        q=smooth(.4,1.29,a)
        r=smooth(.59,1.145,a)
        # Tight tumble under the lamp panel, round impact section, flipped
        # shoulder above the corner reflectors, rising bottom line.
        offx=RP(h)*(1-.85*q)+.033*r*smooth(.76,.55,h)
        offx+=.015*smooth(.38,.69,a)*smooth(1.19,.968,a)*bell(h,.37,.038)
        offy=.043*smooth(.436,.913,a)*(1-.87*smooth(.94,1.25,a))*smooth(.798,.596,h)
        offy+=.011*smooth(.46,.85,a)*smooth(1.28,1.02,a)*bell(h,.363,.031)
        offy-=.03*q*smooth(.35,.119,h)
        x=xt-offx
        y=yt+np.sign(s)*offy
        z=h+(zt-.798)*smooth(.37,.798,h)+.003*(1-q)*smooth(.345,.123,h)
    pt=arr(x,y,z)
    if apply:
        # Attenuate the flare on the face itself.
        pt=blend(pt,flare(arr(x,abs(y),z))*arr(1,np.sign(s),1),smooth(.96,1.16,a))
    return pt
def front(s,h):return bumper(1,s,h)
def rear(s,h):return bumper(-1,s,h)
ENDSURF={1:front,-1:rear}
@functools.lru_cache(maxsize=8)
def side_cut(k):
    w,s,_=SEAM[k]
    u=ENDS[k][0]
    cx,cz,rx,rz,t=WELLS[k]
    xs,ys,zs=body(u,w)
    theta0=np.arctan2((zs-cz)/rz,k*(xs-cx)/rx)
    angle=seq(264 if HI else 175,theta0,pi)
    end_v=.861
    zb=body(0.,end_v)[2]
    zz=seq(65,cz,zb)[1:]
    z=np.r_[cz+rz*sin(angle),zz]
    x=np.r_[cx+k*rx*cos(angle),cx-k*(rx-.24*(zz-cz)**2)]
    # seed from the forward map so the inverse stays on the correct sheet
    ug,wg=np.meshgrid(seq(130,k*.66,u),seq(80,.165,.861))
    p=body(ug,wg)
    tree=cKDTree(p[:,:,[0,2]].reshape(-1,2))
    xz=arr(x,z)
    guess=arr(ug,wg).reshape(-1,2)[tree.query(xz)[1]]
    q=invert(body,xz,guess,tol=1.e-9)
    q[0]=[u,w]
    q[-1,1]=end_v
    return q
@functools.lru_cache(maxsize=8)
def end_cut(k):
    w,s,_=SEAM[k]
    h=seq(192 if HI else 128,ZA[k],ZB[k])
    sa=s-.22*smooth(ZA[k],WELLS[k][1],h)
    for j in range(8):
        x,y,z=parts(bumper(k,sa,h))
        e=ellipse_r(x,z,k)
        sa+=e
    p=arr(sa,h)
    p[0]=[s,ZA[k]]
    return p
def side_poly():
    return Polygon(np.vstack([[[UR,0.],[UF,0.]],side_cut(1),side_cut(-1)[::-1]]))
def bumper_poly(k):
    return Polygon(np.vstack([[[0,ZA[k]]],end_cut(k),[[0,ZB[k]]]]))
def arch_edges(k):
    return np.vstack([at(ENDSURF[k],end_cut(k)[::-1])[:-1],at(body,side_cut(k))])
def wheelhouse(k):
    name='Fore' if k==1 else 'Aft'
    p=arch_edges(k)
    x,y,z=parts(p)
    cx,cz,rx,rz,t=WELLS[k]
    outward=unit(arr((x-cx)/rx,0,np.maximum(0,z-cz)/rz))
    def band(amount,inside):
        return p+outward*amount-arr(0,inside,0)
    grid(name+' | folded arch',[
        p,band(-.0015,.0001),band(-.0031,.00065),band(-.004,.00185),
        band(-.0045,.0034),band(-.0045,.0056),band(-.0042,.012),band(-.0038,.018),
        band(-.001,.022)],(paint,lip),2,rev=(k==1),colors=[0,0,0,0,0,1,1,1])
    liner=band(.001,.016)
    inner=.53 if k==1 else .523
    half=p.copy()
    half[:,1]=inner
    grid(name+' | wheelhouse return',[band(.003,.01),liner,band(-.001,.018),
        band(-.002,.025),band(-.001,.032),band(.007,.05),band(.014,.069),
        half+outward*.014+[0,.025,0],half+outward*.012+[0,.008,0],
        half+outward*.008+[0,.002,0],half],lining,2,rev=(k==1))
    beads=A([p,band(-.0015,.0001),band(-.0031,.00065),band(-.004,.00185),
        band(-.0045,.0034),band(-.0045,.0056),band(-.0042,.012),band(-.0038,.018),
        band(-.002,.025),band(-.001,.032),band(.007,.05),band(.014,.069),
        half+outward*.014+[0,.025,0],half+outward*.012+[0,.008,0],
        half+outward*.008+[0,.002,0],half])
    PAN_CUT[k]=np.vstack([beads[:,0],beads[::-1,-1]])
    def outboard(x,z):return arr(x,inner,z)
    loop=Polygon(half[:,[0,2]])
    panel(name+' | wheelhouse side',outboard,loop,lining,2,-1,.018)


# ---- Greenhouse. Both screen feet follow the actual deck, including the
# varying fore-aft bow. The glass and metal cant rails have a common edge.
CF,AF=1.045,.698
CR,AR=-1.848,-1.812
def base_curve(k,t):
    c,a=(CF,AF) if k>0 else (CR,AR)
    return c+(a-c)*abs(t)**(2.42 if k>0 else 2.7)
def cap_rows():
    return [
    (CR,CENTER(CR),*FOOT(AR)),
    (-1.712,.978,-1.669,.482,.945),
    (-1.538,1.027,-1.509,.482,.984),
    (-1.295,1.088,-1.28,.489,1.053),
    (-1.05,1.151,-1.047,.497,1.12),
    (-.775,1.217,-.774,.504,1.185),
    (-.51,1.267,-.513,.511,1.234),
    (-.31,1.292,-.318,.515,1.26),
    (-.138,1.303,-.158,.52,1.271),
    (.04,1.295,.004,.53,1.263),
    (.215,1.257,.14,.549,1.226),
    (.345,1.209,.221,.571,1.186),
    (.543,1.124,.355,.617,1.102),
    (.795,1.005,.518,.67,.99),
    (CF,CENTER(CF),*FOOT(AF))]
CAN=spline(cap_rows())
def crown(u,t):
    h,l,w,z=parts(CAN(u))
    b=abs(t)
    pt=arr(lerp(u,l,t*t),w*t,lerp(h,z,t*t))
    for k,c,g in [(1,CF,.41),(-1,CR,.23)]:
        u0=base_curve(k,t)
        h0,x0,w0,z0=CAN(c)
        d=deck(u0,t)-arr(lerp(c,x0,t*t),w0*t,lerp(h0,z0,t*t))
        pt=pt+d*smoother(c-k*g,c,u)[...,None]
    return pt
def inv_rails():
    q=seq(500,CR,CF)
    return CubicSpline(CAN(q)[:,1],q),CubicSpline(FOOT(q)[:,0],q)
CANT,FOOT_X=inv_rails()
GLEFT,GRIGHT=FOOT(AR)[0],FOOT(AF)[0]
def quarter(x,r):
    """Edge of glass to the belt rail, r in 0..0.40."""
    u=CANT(x)
    t=r/.40
    a=crown(u,1.)
    b=FOOT(FOOT_X(x))
    gap=b-a
    # Fair with the glass by matching its crossfall in a physical section.
    n=normal(crown,u,1.)
    pitch=np.clip(-n[...,1]/np.maximum(n[...,2],.26),-1.45,-.02)
    room=gap[...,1]
    arch=room*(.33-.114*smooth(.24,.58,x))
    c1=a+arr(0,arch,arch*pitch)
    c2=b-arr(0,room*.192,gap[...,2]*.397)
    c=A(bez([a,c1,c2,b],t))
    # tumblehome is a shallow convex arc below the rain channel
    y=c[...,1]+.0095*sin(pi*t)*smooth(GLEFT,-1.125,x)*smooth(.693,.234,x)
    return arr(x,y,c[...,2])
def quarter_uv(xz):
    x,z=parts(xz)
    a=quarter(x,0.)[...,2]
    b=quarter(x,.4)[...,2]
    return invert(quarter,xz,arr(x,.4*sqrt(np.maximum(.001,(a-z)/(a-b)))),tol=1.e-9)
def quarter_window():
    return path((.585,.898),
        [(.514,.951),(.294,1.092),(.131,1.174)],
        [(.048,1.215),(-.008,1.224),(-.153,1.225)],
        [(-.459,1.229),(-.82,1.144),(-1.073,1.056)],
        [(-1.144,1.031),(-1.196,1.004),(-1.196,.981)],
        [(-1.196,.966),(-1.163,.96),(-1.115,.956)],
        [(-.932,.94),(-.702,.927),(-.492,.918)],
        [(-.122,.904),(.255,.901),(.585,.898)],n=.006,closed=True)
def qwindow_uv():
    p=quarter_window()
    x,z=parts(p)
    z=np.maximum(z,FOOT(FOOT_X(x))[...,2]+.004)
    return ccw(quarter_uv(arr(x,z)))
def cap_fun(u,v):return crown(u,v/.532)
def build_greenhouse():
    glazing()
    # lower front and rear closing panels
    for k,u,m in [(1,UF,'Bonnet'),(-1,UR,'Engine cover')]:
        t=seq(200,-1.,1.)
        poly=Polygon(np.vstack([arr(u,-.68),arr(u,.68),arr(base_curve(k,t[::-1]),t[::-1]*.68)]))
        def fun(a,b):return deck(a,b/.68)
        panel('Body | '+m,fun,poly,paint,step=SPACING*.88 if k==1 else SPACING*.68,scale=(1.,1.) if k==1 else (2.1,.83))
        if k>0:
            b=path((AF,1.),(UF-.044,1.),[(UF-.012,1.),(UF,.964),(UF,.909)],n=.003)
            tube('Body | '+m+' shut',at(deck,b),.00191,gasket,2)
        else:
            uv=path((AR,0.),[(-1.848,.0),(-1.849,.023),(-1.893,.044)],
                     [(-1.962,.077),(-2.058,.086),(UR,.0857)],n=.002)
            tube('Body | '+m+' shut',at(body,uv),.00156,gasket,2,n=10)



# ---- Opening profiles and blades.
def zshift(fun,d,axis=(1.,0.,0.)):
    def f(u,v):return fun(u,v)+A(axis)*d
    return f
def ring_x(name,fun,curve,section,m,side=0,k=1,colors=None,fac=None):
    """Loft a converging aperture along the vehicle axis."""
    p=ccw(curve)
    q=[]
    for dr,dx in section:
        s,z=parts(inset(p,dr))
        fx=1 if fac is None else fac(s,z)
        q.append(fun(s,z)+arr(k*dx*fx,0,0))
    return grid(name,q,m,side,rev=k<0,loop=True,colors=colors)
def smooth_reveal(name,fun,curve,side,k,outer,inner,width,depth):
    p=ccw(curve)
    ramp=[(0,0),(.16,.004),(.31,.024),(.48,.072),(.65,.16),(.79,.29),(.9,.46),(.972,.68),(1.,1.)]
    pts=[]
    for a,b in ramp:
        s,z=parts(inset(p,width*a))
        pts.append(fun(s,z)+arr(-k*depth*b,0,0))
    return grid(name,pts,[outer,inner],side,rev=k<0,loop=True,colors=[0]*7+[1])
def lensface(name,fun,p,mat,side=0,sg=1,depth=.004,z=0.,bev=.001,step=.006):
    """Thin eased perimeter seat on a mould."""
    d=bev
    q=ccw(p)
    ring_x(name+' | edge',fun,q,[(0,z-depth),(0,z-d),(.14*d,z-.49*d),(.44*d,z-.16*d),(.72*d,z-.043*d),(d,z)],mat,side,sg)
    return panel(name,zshift(fun,z*sg),Polygon(inset(q,d)),mat,side,sg,step)
def blade(name,line,section,m,side=0,colors=None,rev=False,close=True):
    # line travels in a generally positive y direction. Section coordinates XZ.
    pt=A(line)[None,:,:]+A(section)[:,None,[0,0,1]]*[1,0,1]
    return grid(name,pt,m,side,rev=rev,across=close,colors=colors)
def mouth():
    p=rounded(0.,.269,.658,.188,.024,18,75)
    p[:,0]*=1.-.045*smooth(.238,.373,p[:,1])
    return ccw(p)
def side_mouth():
    p=path((.341,.396),
        [(.325,.424),(.345,.47),(.401,.477)],
        [(.468,.485),(.67,.487),(.759,.487)],
        [(.827,.487),(.856,.46),(.861,.416)],
        [(.868,.366),(.869,.261),(.867,.207)],
        [(.867,.191),(.863,.185),(.849,.184)],
        [(.754,.181),(.54,.178),(.466,.18)],
        [(.410,.181),(.39,.201),(.378,.239)],
        [(.364,.285),(.357,.347),(.341,.396)],n=.0035,closed=True)
    return ccw(p)
def splitter_line(s):
    return .154-.043*smooth(.906,1.061,s)
def splitter_region():
    s=seq(240,0,1.055)
    return Polygon(np.vstack([arr(s,splitter_line(s)),[[1.055,.108],[0.,.108]]]))
def front_ducts():
    a=mouth();b=side_mouth()
    return bumper_poly(1)-sh.union_all([Polygon(a),Polygon(b),splitter_region()])
def coreface(s,h):
    return arr(2.185-.228*s*s,s,h)
def inlet_face(s,h):
    x,y,z=parts(front(s,.367))
    return arr(x-.013*(h-.365),y,h+.008*(s-.34))
def cooling():
    p=mouth()
    # Rounded tooling hem, short painted return, then the dark throat.
    ring_x('Nose | centre cooling lip',front,p,[(0.,0.),(.0024,-.0001),(.0044,-.00065),(.0067,-.0021),
        (.0085,-.0043),(.01,-.008),(.0118,-.014),(.0144,-.026),(.017,-.038),(.0175,-.043),(.0175,-.047)],
        [paint,lip],colors=[0,0,0,0,0,0,0,0,0,1])
    inside=inset(p,.0175)
    a=at(front,inside)-[.047,0,0]
    q=inset(p,.021)
    b=at(coreface,q)
    grid('Nose | centre throat',[a+[.0004,0,0],a-[.004,0,0],blend(a,b,.15),blend(a,b,.87),b,b-[.007,0,0]],black,loop=True)
    panel('Nose | cooler tank',zshift(coreface,-.004),Polygon(q),deep,step=.009)
    # Thin folded horizontal ribs and nine stiffeners.
    lines=[]
    for h in seq(23,.205,.329):
        w=.27-.004*bell(h,.328,.012)
        lines.append(coreface(seq(32,-w,w),h))
    fins=mat('Heat exchanger | graphite aluminium',(.139,.147,.155),.67,.382,.035,emit=(.14,.14,.155,.082))
    bundles('Nose | cooler corrugations',lines,.00149,fins,n=8,ry=.00117,axis=(1,0,0))
    lines=[coreface(s,seq(5,.2,.337))+[.0028,0,0] for s in seq(8,-.266,.266)]
    bundles('Nose | cooler ladders',lines,.0025,black,n=8)
    def sensor_pad(s,h):
        return arr(2.176+(s-.268)*.97,s,h)
    shape=rounded(.288,.27,.045,.142,.008,9,6)
    lensface('Nose | inboard mount',sensor_pad,shape,black,2,depth=.015,z=.002,bev=.003)
    for i,(ra,dx,m) in enumerate([(.015,.003,gasket),(.012,.0035,carbon),(.009,.004,deep),(.006,.005,lacquer)]):
        lensface('Nose | range transducer '+str(i),sensor_pad,oval(.282,.293,ra,ra,56),m,2,z=dx,bev=.00038,step=.004)
    return fins
def flank_intakes(fins):
    p=side_mouth()
    s,h=parts(p)
    # The large scoop is a rolled part. The floor ramps up behind the lip,
    # the brow tapers back over the running light, the upright is left square.
    taper=smooth(.805,.696,s)
    low=smooth(.266,.184,h)
    high=smooth(.403,.485,h)
    sidecut=smooth(.755,.848,s)
    inner_width=.012+.016*low+.013*high-.008*sidecut
    aa=inset(p,inner_width)
    edge=at(front,p)
    lipend=at(inlet_face,aa)-arr(.042+.013*low+.02*high-.023*sidecut,0.,0.)
    # Top follows the pressed skin into the duct without a radial pinch.
    rounds=[(0,0),(.095,.005),(.194,.023),(.32,.079),(.456,.183),(.60,.343),(.757,.56),(.891,.786),(1,1)]
    pieces=[]
    for r,t in rounds:
        seat=at(front,inset(p,inner_width*r))
        pos=seat+arr((lipend[:,0]-at(front,aa)[:,0])*t,0.,0.)
        pos[:,1:]=blend(pos[:,1:],lipend[:,1:],t)
        pieces.append(pos)
    grid('Nose | intake bellmouth',pieces,paint,2,loop=True)
    sleeve=inset(p,inner_width+.015)
    b=at(inlet_face,sleeve)-[.135,0,0]
    grid('Nose | induction tunnel',[lipend+[.0004,0,0],lipend-[.002,0,0],blend(lipend,b,.066),blend(lipend,b,.57),b,b-[.006,0,0]],black,2,loop=True)
    panel('Nose | side matrix',zshift(inlet_face,-.139),Polygon(sleeve),deep,2,step=.01)
    # Fins recessed into both intercoolers.
    lines=[inlet_face(seq(27,.433,.808),h)-[.132,0,0] for h in seq(27,.227,.398)]
    bundles('Nose | side matrix fins',lines,.00146,fins,2,n=6,axis=(1.,0.,0.),ry=.00106)
    lines=[inlet_face(s,seq(4,.215,.431))-[.129,0,0] for s in seq(9,.445,.8)]
    bundles('Nose | matrix channels',lines,.00235,black,2,n=8)
    # Three aerofoils, with a narrow double-rolled bright leading edge.
    section=[(-.071,.0028),(-.055,.0046),(-.014,.0054),(-.0045,.0041),(-.0017,.0033),(-.0004,.0022),
             (0.,.0013),(.0001,-.00134),(-.0003,-.0022),(-.0012,-.00299),(-.0044,-.0042),
             (-.023,-.0053),(-.05,-.0051),(-.071,-.0033)]
    for i,h in enumerate([.245,.293,.341]):
        s0=[.391,.377,.361][i]
        s=seq(80,s0,.808)
        line=inlet_face(s,h+.004*(s-.4))+arr(-.026-.002*i-.004*smooth(s0+.053,s0,s),0,0)
        blade('Nose | shutter %d'%(i+1),line,section,[lacquer,chrome,titanium],2,
              [0,0,0,0,2,1,1,1,2,0,0,0,0,0],rev=True)
    # Link between active cooling shutters.
    post=rounded(.618,.299,.026,.19,.0065,7,14)
    lensface('Nose | shutter spine',inlet_face,post,black,2,depth=.102,z=-.044,bev=.0035)
    for i,h in enumerate([.221,.269,.317,.365]):
        shank=rounded(.618,h,.024,.023,.0038,6,3)
        lensface('Nose | stop %d'%i,inlet_face,shank,carbon,2,depth=.014,z=-.034,bev=.0016)
        lensface('Nose | stop socket %d'%i,inlet_face,rounded(.618,h,.012,.012,.0034,6,3),deep,2,depth=.002,z=-.0335,bev=.00075)
    # Upright corner air curtain: a separate black blade with generous radii.
    upr=path((.8,.188),
        [(.791,.188),(.788,.2),(.786,.215)],(.779,.386),
        [(.777,.417),(.783,.43),(.801,.437)],
        [(.813,.443),(.834,.446),(.845,.436)],
        [(.863,.421),(.865,.383),(.865,.341)],
        (.866,.207),[(.866,.192),(.858,.187),(.841,.187)],(.8,.188),n=.003,closed=True)
    def curtain(s,h):
        x,y,z=parts(front(s,h))
        f=smooth(.787,.865,s)
        g=smooth(.234,.408,h)
        return arr(x+.011+.011*bell(s,.82,.042)-.01*f+.019*g,y-.002-.004*g,z)
    lensface('Nose | air curtain',curtain,upr,black,2,depth=.077,z=.0,bev=.009,step=.0043)
    # Moulded blanking strip above the DRL.
    brow=path((.371,.419),[(.379,.445),(.404,.457),(.458,.458)],(.756,.461),
        [(.802,.46),(.833,.45),(.825,.435)],[(.82,.421),(.789,.411),(.728,.41)],
        (.376,.408),[(.372,.408),(.369,.416),(.371,.419)],n=.004,closed=True)
    lensface('Nose | inner brow',inlet_face,brow,black,2,depth=.04,z=-.054,bev=.0037)
def front_ribbon():
    # Black waist across the three inlets
    def ribbon(s,h):
        x,y,z=parts(front(s,h))
        return arr(x+.0035-.01*smooth(.335,.492,abs(s)),y,z)
    rim=rounded(0.,.378,.821,.045,.011,12,65)
    rim[:,1]+=.009*smooth(.14,.47,abs(rim[:,0]))
    lensface('Nose | centre crosspiece',ribbon,rim,black,depth=.05,z=.001,bev=.0036,step=.0045)
    tube('Nose | divider glint',ribbon(seq(112,-.421,.421),.396+.009*smooth(.14,.47,abs(seq(112,-.421,.421))))+[.0008,0,0],.0018,lacquer)
    for i,(r,dep,m) in enumerate([(.0093,.0019,deep),(.0076,.0025,carbon),(.0054,.0028,black)]):
        lensface('Nose | centre proximity %d'%i,ribbon,oval(.268,.369,r,r,48),m,2,depth=.002,z=dep,bev=.00041,step=.0035)
    def run(s,h):
        xx,yy,zz=parts(front(s,h))
        return arr(xx-.002-.004*smooth(.49,.758,s),yy,zz)
    bar=path((.371,.393),[(.397,.393),(.434,.418),(.487,.42)],(.759,.425),
             [(.781,.425),(.79,.42),(.789,.406)],(.789,.386),
             [(.789,.378),(.778,.375),(.764,.375)],(.438,.373),
             [(.395,.372),(.365,.377),(.362,.384)],[(.36,.389),(.364,.392),(.371,.393)],n=.0033,closed=True)
    lensface('Nose | running light cassette',run,bar,lacquer,2,depth=.066,z=.0014,bev=.0037,step=.0038)
    strip=path((.469,.396),[(.474,.402),(.488,.406),(.502,.4065)],(.751,.411),
             [(.764,.411),(.769,.408),(.769,.4015)],
             [(.769,.398),(.767,.397),(.762,.397)],(.473,.391),
             [(.468,.391),(.465,.392),(.469,.396)],n=.0026,closed=True)
    lensface('Nose | light guide bezel',run,strip,chrome,2,z=.0029,bev=.0014,step=.0026)
    lensface('Nose | horizontal signature',run,inset(ccw(strip),.00205),led,2,z=.00364,bev=.00081,step=.0026)
    s=seq(85,.457,.789)
    tube('Nose | bright lower blade',run(s,.378+(s-.457)*.012)+[.0023,0,0],.0018,chrome,2,n=10)
    a=path((.432,.3745),[(.43,.389),(.451,.405),(.468,.418)],n=14)
    tube('Nose | daylight joint',at(run,a)+[.00181,0.,0.],.00091,gasket,2,n=8)
    tube('Nose | guide lip',run(s,.408+(s-.457)*.016)+[.00196,0.,0.],.00069,titanium,2,n=8)
def front_parts():
    fins=cooling()
    flank_intakes(fins)
    front_ribbon()
    front_chin()
    front_marker()


# ---- Elliptical lamps. Project the aperture in a tilted construction plane,
# so the rim is round in elevation and has the longer sweep in plan.
def lamp_plane(u,v):
    p=body(u,v)
    return arr(*lamp_coordinates(p),p[...,2])
def lamp_uv(a,b):
    return invert(lamp_plane,arr(a*1.061,b*1.045),arr(1.91-.229*b+.039*a,.065+.055*a-.006*b),axes=(0,1),tol=1.e-8)
def lamp_foot(a,b):return at(body,lamp_uv(a,b))
def lamp_cut():
    t=seq(280 if HI else 198,0,tau,True)
    return lamp_uv(cos(t),sin(t))
def light_coords(t,r):
    return r*cos(t),r*sin(t)
def lamp_shell():
    # The outer cover, polished black ceramic band and crimped gasket
    t=seq(280 if HI else 198,0,tau,True)
    a,b=cos(t),sin(t)
    rim=lamp_foot(a,b)
    ip=arr(1.781-.188*b-.057*a,.685+.132*a+.004*b,.735+.132*b)
    xdir=A([.691,.182,.699])
    centre=A([1.781,.685,.735])
    def edge(r,d):
        return centre+(rim-centre)*r+xdir*d
    section=[(1.,0.),(.997,.00015),(.992,.00005),(.988,-.00058),
             (.983,-.00195),(.98,-.0034),(.976,-.0036),(.973,-.002),
             (.968,.00034),(.961,.0015),(.943,.0025),(.929,.0029),
             (.922,.0026),(.914,.0025),(.907,.0025),(.901,.002),
             (.892,.001),(.883,.0002),(.867,-.0009),(.853,-.0036),(.844,-.0084)]
    colors=[0,0,0,0,1,1,1,1,2,2,2,3,3,2,2,2,2,2,2,2]
    grid('Optic | rolled aperture and clamp',[edge(r,d) for r,d in section],
         [paint,gasket,lacquer,titanium],2,loop=True,colors=colors)
    tube('Optic | perimeter wire',edge(.859,-.0013),.00125,titanium,2,9,True,axis=xdir)
    tube('Optic | inner pearl',edge(.823,-.0126),.00076,carbon,2,7,True,axis=xdir)
    # A low convex optical cover with a smooth dome and a continuous outer rim.
    # Fourier continuation of the measured edge avoids facets in reflections.
    r0=.928
    d0=.00355
    delta=edge(r0,d0)-(centre+(ip-centre)*r0+xdir*d0)
    coeff=np.fft.rfft(delta,axis=0)/len(t)
    def lens(A0,B0):
        q=(A0+1j*B0)/r0
        p=arr(1.781-.188*B0-.057*A0,.685+.132*A0+.004*B0,.735+.132*B0)
        out=p+(d0+.0435*(1-abs(q)**2))[...,None]*xdir+coeff[0].real
        qi=q
        for i in range(1,16):
            out+=2*np.real(qi[...,None]*coeff[i])
            qi=qi*q
        return out
    panel('Optic | compound clear cover',lens,Polygon(arr(a,b)*r0),optic,2,1,.0054 if HI else .008,scale=(.14,.223))
    # The housing lies behind the four emitters. Bands follow the rim then
    # sweep back to the compact square carrier.
    seat=arr(1.582-.02*a-.002*b,.685+.103*a,.735+.106*b)
    nose=edge(.844,-.0084)
    rail=edge(.76,-.052)
    rail[:,0]=np.maximum(rail[:,0],seat[:,0]+.006)
    def shroud(v):
        r=blend(nose,seat,v)
        r[:,0]-=.011*sin(pi*v)
        r[:,1:]+=arr(.009*a,.009*b)*sin(pi*v)
        return r
    profile=[0,.035,.051,.079,.103,.11,.12,.208,.23,.248,.36,.52,.7,.855,.94,.984,1.]
    pts=[shroud(v) for v in profile]
    grid('Optic | sculpted lamp well',pts,[lacquer,black,titanium,smoke],2,loop=True,
         colors=[0,0,2,0,0,3,0,0,2,0,1,1,0,0,1,1])
    # Fine diagonal ribs at the return and the cut-off reflector.
    rails=[]
    for angle in np.r_[seq(85,2.08,3.53),seq(77,3.88,5.15)]:
        w=seq(7,.165,.548)
        th=angle+.124*(w-.165)
        a1,b1=cos(th),sin(th)
        base=lens(a1*r0,b1*r0)
        p=centre+(base-centre)*(.844/r0)-.0115*xdir
        q=arr(1.582-.02*a1-.002*b1,.685+.103*a1,.735+.106*b1)
        r=blend(p,q,w)
        r[:,0]-=.011*sin(pi*w)
        r[:,1:]+=arr(.0054*a1,.0054*b1)*sin(pi*w)[:,None]
        rails.append(r)
    bundles('Optic | fluted return',rails,.000625,alloy,2,n=6,axis=(0,0,1))
    def back(a,b):return arr(1.582-.02*a-.002*b,.685+.103*a,.735+.106*b)
    panel('Optic | graphite reflector back',back,Polygon(arr(a,b)),black,2,1,.013,scale=(.11,.11))
    tube('Optic | reflector recess',seat,.0027,carbon,2,10,True)
def tiny_facets(name,fun,uv,dims,height,m,side=0,k=1,pattern=None):
    """A batch of faceted lozenges on a surface, with real relief."""
    p=A(uv)
    w,h=dims
    delta=A([[w,0.],[0.,h],[-w,0.],[0.,-h],[0.,0.]])
    q=p[:,None,:]+delta[None,:,:]
    v=at(fun,q)
    v[:,4]+=height*normal(fun,*parts(p),k)
    f=A([[0,1,4],[1,2,4],[2,3,4],[3,0,4]])[None]+np.arange(len(p))[:,None,None]*5
    return obj(name,v,f.reshape(-1,3),m,side,k<0,shade=False,mi=pattern)
def lamp_projectors():
    for i,(lr,up) in enumerate([(-1,1),(1,1),(-1,-1),(1,-1)]):
        cx=1.711-.039*up-.005*lr
        yc=.688+.0398*lr
        zc=.7365+.0367*up
        tag='Matrix %s | '%('ABCD'[i])
        def f(y,z):
            return arr(cx-.148*y-.101*z,y*.919+yc,.922*z+zc)
        # Diecast carrier, flared bezel, thin chrome frame and inset glass.
        rim=rounded(0.,0.,.077,.060,.018,12,9)
        def profile(w,h,r,offset):
            return at(f,rounded(0,0,w,h,r,12,9))+[offset,0.,0.]
        ringspec=[(.064,.055,.016,1.565-cx),(.066,.054,.016,-.054),(.068,.054,.016,-.03),
                  (.071,.056,.016,-.023),(.071,.056,.016,-.019),(.074,.058,.017,-.018),
                  (.075,.06,.017,-.015),(.075,.060,.017,-.009),(.074,.059,.017,-.007),
                  (.071,.056,.016,-.004),(.069,.055,.015,-.002),(.066,.052,.015,-.001),
                  (.065,.051,.015,-.0001),(.063,.049,.014,0.),(.061,.047,.013,.0003),
                  (.059,.045,.012,-.0002),(.057,.044,.012,-.0017),(.055,.042,.011,-.0043)]
        grid(tag+'carrier',[profile(*v) for v in ringspec],[black,lacquer,carbon,titanium,alloy,chrome],2,
            loop=True,colors=[0,0,2,1,1,3,1,2,1,1,3,4,3,5,4,5,4])
        # Rounded convex diffuser
        def opticface(y,z):return f(y,z)+arr(.0005-2.4*y*y-4.7*z*z,0,0)
        lensface(tag+'opal cell',opticface,rounded(0,0,.055,.042,.011,10,10),pearl,2,depth=.009,z=-.0005,bev=.001,step=.0029)
        lensface(tag+'source',opticface,rounded(0,0,.0305,.0267,.0105,10,6),led,2,z=.00021,bev=.0015,step=.0026)
        points=[]
        for j in range(-9,10):
            for l in range(-12,13):
                v=(.0021*(l+(j%2)*.5),j*.002)
                if (abs(v[0])/.0261)**4+(abs(v[1])/.0195)**4<.93 and (abs(v[0])/.016)**3+(abs(v[1])/.0139)**3>.99:points.append(v)
        tiny_facets(tag+'microprisms',opticface,points,(.0008,.00083),.00043,alloy,2)
        # Raised machinings on top of the module.
        bundles(tag+'heat sink', [arr(seq(6,1.598,cx-.024),yc+j*.0061,zc+.0275) for j in range(-3,4)],.00099,carbon,2,n=6)
    # Small central recessed optic and upper reflector.
    def projector(y,z):return arr(1.684-.074*y,y+.688,z+.736)
    for i,(r,x,m) in enumerate([(.038,-.022,carbon),(.032,-.0195,titanium),(.030,-.017,lacquer),(.026,-.013,smoke),(.023,-.011,black),(.019,-.0085,lacquer)]):
        lensface('Matrix | central barrel '+str(i),projector,oval(0,0,r,r,64),m,2,z=x,depth=.024,bev=.00146,step=.0045)
    tv=seq(110,.88,2.23)
    tube('Matrix | canopy reflector',arr(1.624-.014*cos(tv),.685+.088*cos(tv),.731+.087*sin(tv)),.003,smoke,2)
    # Two shallow cut-off reflectors and the short metal bridges between
    # the paired projector modules.
    for sign in [1,-1]:
        y=seq(69,-.053,.053)
        w=1-(y/.053)**2
        z=.737+sign*(.072+.016*w)
        rows=[]
        for t in seq(12):
            rows.append(arr(1.592+.038*t+.004*w,.687+y*(1-.16*t),z-sign*(.011*t+.0014*sin(pi*t))))
        grid('Matrix | deflector shield',rows,[lacquer,titanium,carbon],2,rev=sign>0,colors=[2,2,2,0,0,0,0,0,0,0,1,1])
        tube('Matrix | shield return',rows[-1],.00092,titanium,2,n=8)
        bar=rounded(.688,.7365+sign*.037,.031,.019,.0038,7,8)
        def bridge(y,z):return arr(1.696-sign*.039-.134*(y-.688),y,z)
        lensface('Matrix | projector web',bridge,bar,carbon,2,z=.0,depth=.029,bev=.0018,step=.0023)


def front_marker():
    # Amber side blade follows the arch and the bumper parting line.
    s=seq(240,.96,SEAM[1][1])
    p=SEAM[1][2](s)
    zfun=CubicSpline(p[::-1,0],p[::-1,2])
    def marker(x,h):
        z=zfun(x)+h
        seed=arr(UF-h*3.,.272+(1.508-x)*.42-h*.32)
        return at(body,invert(body,arr(x,z),seed,tol=2.e-8))
    frame=path((1.516,.0017),(1.733,.0017),[(1.727,.0142),(1.716,.027),(1.688,.03)],
        [(1.633,.033),(1.513,.035),(1.477,.036)],[(1.493,.025),(1.508,.01),(1.516,.0017)],n=.002,closed=True)
    face=path((1.517,.0045),(1.715,.0045),[(1.704,.023),(1.703,.024),(1.663,.0257)],(1.488,.0315),
              [(1.501,.021),(1.512,.008),(1.517,.0045)],n=.0024,closed=True)
    medallion('Corner | sidemarker seat',marker,frame,gasket,2,-1,.00245,.001,.004,.003)
    medallion('Corner | amber blade',marker,face,amber,2,-1,.0037,.001,.003,.0027)
    points=[]
    for j in range(8):
        for i in range(55):
            x=1.501+i*.0038+j%2*.0019
            h=.0072+j*.00287
            if Polygon(face).buffer(-.0027).contains(sh.Point(x,h)):points.append((x,h))
    def spark(x,h):return marker(x,h)-.004*normal(marker,x,h)
    tiny_facets('Corner | reflex pins',spark,points,(.00151,.00132),.00068,honey,2,-1)
    q=path((1.528,.0119),(1.681,.0101),[(1.691,.01),(1.694,.012),(1.692,.014)],
           [(1.687,.018),(1.675,.019),(1.654,.0193)],(1.533,.023),
           [(1.526,.023),(1.519,.012),(1.528,.0119)],n=.0016,closed=True)
    guide=mat('Amber | narrow light guide',(.799,.246,.001),.14,.22,.05,emit=(1.,.328,.0001,1.78),spec=.12)
    medallion('Corner | amber light guide',marker,q,guide,2,-1,.00414,.00065,.0014,.0019)
    for j in [1.523,1.535]:
        h=seq(13,.005,.028)
        tube('Corner | lens split',spark(j-.99*(h-.005),h),.00068,bronze,2,7)
def front_chin():
    # Two-stage lower blade with upturned ends and a separate flexible skirt.
    s=seq(312,0,1.041)
    panel('Aero | front pressure skirt',front,splitter_region()&bumper_poly(1),black,2,1,.0042)
    tube('Aero | splitter leading seam',front(s,splitter_line(s)),.00132,gasket,2,n=8)
    turn_under(1)
    e=end_cut(1)
    s=seq(62,.862,np.interp(.194,e[::-1,1],e[::-1,0]))
    tube('Shut | nose lower corner',front(s,.194-.005*smooth(.84,.92,s)),.00123,gasket,2,n=8)
    # Park sensors and the flush circular towing boss.
    for j,(u,h,d,side) in enumerate([(.269,.445,.0119,2),(.0,.435,.0047,0)]):
        lensface('Nose | parking eye seat %d'%j,front,oval(u,h,d,d*.912,48),lip,side,z=.00042,bev=.0002,step=.0026)
        lensface('Nose | parking eye %d'%j,front,oval(u,h,d-.0012,.912*(d-.0012),48),paint,side,z=.00103,bev=.00044,step=.0025)


# ---- The shield is actual enamel relief. The sharp highlight and colour
# engraving come from the supplied artwork, never from the reference car.
def shield():
    from scipy.ndimage import map_coordinates,gaussian_filter
    brand=Path(__file__).resolve().parents[3]/'engine/page/brands'
    icon=bpy.data.images.load(str(brand/'steiner-icon.webp'))
    relief=np.array(icon.pixels[:],np.float32).reshape((icon.size[1],icon.size[0],4))
    height=gaussian_filter(smooth(.06,.42,relief[:,:,0])*relief[:,:,3],1.28)
    bpy.data.images.remove(icon)
    graphic=bpy.data.images.load(str(brand/'steiner-badge.webp'))
    assert graphic.size[0]==512 and len(graphic.pixels)>0
    graphic.filepath_raw=str(WORK/'steiner_badge.png')
    graphic.file_format='PNG'
    graphic.save()
    bpy.data.images.remove(graphic)
    graphic=bpy.data.images.load(str(WORK/'steiner_badge.png'))
    graphic.name='Steiner | enamel artwork'
    graphic.pack()
    m=mat('Shield | fired gold',(.77,.58,.316),.45,.265,.066,spec=.21)
    nodes=m.node_tree.nodes
    tex=nodes.new('ShaderNodeTexImage')
    tex.location=(-580,170)
    tex.image=graphic
    m.node_tree.links.new(tex.outputs['Color'],nodes.get('Principled BSDF').inputs['Base Color'])
    # The fitted edge follows the alpha contour, with a separate machined rim.
    half=path((256.,32.),[(336.,32.),(405.,55.),(446.,75.)],
                        [(451.,260.),(416.,391.),(256.,479.)],n=55)
    u=np.vstack([half,half[-2:0:-1]*[-1.,1.]+[512.,0.]])
    scale=.0896/386.
    edge=ccw((u-[256.,256.])*[scale,-scale])
    def hood(s,h):
        xx=2.059-h*.945
        t=s/FOOT(xx)[...,1]
        return deck(xx,t)
    def uv(p):return p/(512.*scale)+.5
    def graphicface(s,h):
        p=arr(s,h)
        tx,ty=parts(uv(p)*256.-.5)
        r=map_coordinates(height,[ty.ravel(),tx.ravel()],order=3,mode='nearest').reshape(s.shape)
        d=.00213+.00038*r+.00054*(1.-(s/.044)**2-(h/.06)**2)
        return hood(s,h)+d[...,None]*normal(hood,s,h)
    grid('Crest | plated brass rim',
        [off(hood,inset(edge,-.00085),-.0005),off(hood,inset(edge,-.00085),.00035),
         off(hood,inset(edge,-.00067),.00182),off(hood,inset(edge,-.00031),.00233),
         at(graphicface,edge)], [enamel,bronze,gold],loop=True,colors=[0,1,2,2])
    panel('Crest | Steiner shield',graphicface,Polygon(edge),m,step=.00042 if HI else .00072,uvfun=uv)


# ---- Side stampings and the shut hardware
def side_uv(s,h):return body_uv(arr(-s,h))
def side_surface(s,h):return at(body,side_uv(s,h))
def metric_left(fun,uv,closed=True):
    # Signed 1 m tangent-plane offset in the parameters of a surface.
    p=at(fun,uv)
    t=unit(np.roll(p,-1,0)-np.roll(p,1,0) if closed else np.gradient(p,axis=0))
    a=(at(fun,uv+[1.e-5,0])-at(fun,uv-[1.e-5,0]))/2.e-5
    b=(at(fun,uv+[0,1.e-5])-at(fun,uv-[0,1.e-5]))/2.e-5
    n=unit(np.cross(a,b))
    q=unit(np.cross(n,t))
    det=dot(a,a)*dot(b,b)-dot(a,b)**2
    return arr((dot(q,a)*dot(b,b)-dot(q,b)*dot(a,b))/det,(dot(q,b)*dot(a,a)-dot(q,a)*dot(a,b))/det)
def shutline(name,fun,centre,side=2,closed=False,r=.0039,limit=True):
    d=metric_left(fun,centre,closed)
    def rail(offset):
        q=centre+d*offset
        if not closed and limit:
            for i,j in [(0,1),(-1,-2)]:
                diff=q[j]-q[i]
                q[i]=q[i]-diff*(q[i,1]/diff[1])
                q[i,1]=0.
        return q
    profile=[(-1.,0.),(-.8,-.00006),(-.62,-.00029),(-.491,-.00061),(-.408,-.00118),
             (-.344,-.0026),(-.323,-.005),(-.31,-.009),(.31,-.009),(.323,-.005),(.344,-.0026),
             (.408,-.00118),(.491,-.00061),(.62,-.00029),(.8,-.00006),(1.,0.)]
    p=[off(fun,rail(delta*r),height) for delta,height in profile]
    grid(name,p,[paint,lip,gasket,deep],side,loop=closed,colors=[0,0,0,0,1,2,3,3,3,2,1,0,0,0,0])
    return Polygon(rail(-r)),Polygon(rail(r))
def door_outline():
    # Lean B-edge and long rising bottom, cranked out over the sill.
    return path((.659,0),[(.714,.042),(.763,.123),(.776,.212)],
                [(.791,.337),(.754,.542),(.72,.657)],
                [(.716,.67),(.712,.676),(.697,.676)],
                [(.48,.673),(.122,.659),(-.111,.629)],
                [(-.229,.613),(-.284,.59),(-.337,.53)],
                [(-.425,.43),(-.523,.311),(-.552,.221)],
                [(-.578,.137),(-.543,.062),(-.496,0.)],n=.0044 if HI else .0062)
def door_grip():
    aperture=path((.256,.73),[(.269,.751),(.286,.764),(.318,.766)],
        [(.361,.769),(.42,.772),(.453,.77)],
        [(.479,.769),(.489,.759),(.483,.738)],
        [(.477,.717),(.469,.698),(.446,.696)],
        [(.421,.692),(.379,.691),(.348,.693)],
        [(.329,.694),(.318,.702),(.312,.716)],(.271,.716),
        [(.255,.716),(.248,.719),(.256,.73)],n=.0028,closed=True)
    return ccw(aperture)
def grip_assembly():
    p=door_grip()
    # Open finger cup, shadowed upper return under the release.
    c=A([.376,.738])
    pts=[]
    for factor,d in [(1.,0.),(.977,.0001),(.945,-.00057),(.892,-.0032),(.83,-.009),
                     (.774,-.014),(.67,-.021),(.56,-.0247),(.45,-.0255),(.29,-.026),(.11,-.0265)]:
        q=blend(c,p,factor)
        pt=at(side_surface,q)+arr(0,d,0)
        pt[:,2]+=(-d)*.35
        pts.append(pt)
    grid('Door | pocket',pts,[paint,lip,black],2,loop=True,colors=[0,0,0,0,1,1,1,2,2,2])
    center=blend(c,p,.115)
    def socket(s,h):return side_surface(s,h)+[0,-.0266,.0092]
    panel('Door | paddle stop',socket,Polygon(center),black,2,step=.0028)
    btn=path((.261,.729),[(.273,.746),(.291,.758),(.318,.761)],
        [(.354,.764),(.427,.766),(.455,.765)],
        [(.475,.764),(.48,.756),(.476,.74)],
        [(.473,.729),(.471,.724),(.459,.723)],
        [(.41,.72),(.308,.72),(.268,.72)],
        [(.259,.72),(.257,.723),(.261,.729)],n=.0028,closed=True)
    btn=ccw(btn)
    def handle(s,h):
        return side_surface(s,h)+arr(0,.0051+.0024*bell(h,.743,.017),0)
    # Black pusher and a satin lower shadow line.
    rings('Door | grip gasket',side_surface,btn,[(-.0017,-.008),(-.0017,.0002),(-.0007,.0005),(.002,.0006)],gasket,2)
    rings('Door | release case',handle,btn,[(0,-.020),(0,-.004),(.00044,-.0028),(.0014,-.0016),
          (.0026,-.00058),(.0042,-.00013),(.006,0)],[black,lip,paint],2,colors=[0,1,1,2,2,2])
    panel('Door | flush handle',handle,Polygon(inset(btn,.006)),paint,2,step=.0029)
    tube('Door | lower catch',handle(seq(42,.312,.455),.7224)+[0,-.0022,0],.00096,titanium,2,n=8)
def scoop_cut():
    p=path((.646,.578),[(.651,.613),(.703,.769),(.74,.815)],
           [(.762,.844),(.806,.856),(.856,.858)],
           [(.903,.86),(.925,.842),(.919,.806)],
           [(.912,.764),(.793,.61),(.742,.571)],
           [(.723,.555),(.698,.551),(.67,.552)],
           [(.651,.553),(.644,.56),(.646,.578)],n=.003,closed=True)
    return ccw(p)
def ram_intake():
    p=scoop_cut()
    s,h=parts(p)
    # A radiused rolled hem turns into the side duct. Deepest at the
    # forward lip, narrowing into the outboard intercooler.
    base=A([.773,.706])
    scale=smooth(.6,.833,h)
    shape=arr(.018+.04*scale,.007+.017*scale)
    final=inset(p,.016)
    def section(dr,dy,shift=0.):
        q=blend(p,final,dr/.016)
        mark=at(side_surface,q)
        return mark+arr(-shape[:,0]*shift,dy,shape[:,1]*shift)
    spec=[(0.,0.),(.0022,.00004),(.00427,-.00015),(.00635,-.00089),(.0081,-.0022),
          (.0093,-.00435),(.01035,-.0077),(.01058,-.0102),(.0109,-.0116),
          (.01134,-.0128),(.0124,-.0133),(.01356,-.0133),(.0147,-.0138),(.01564,-.01485),(.016,-.0162)]
    collar=[section(*q) for q in spec]
    grid('Quarter | charge air intake lip',collar,[paint,lip,lacquer,titanium],2,loop=True,
        colors=[0,0,0,0,0,0,1,2,2,3,3,2,2,2])
    near=collar[-1]
    # A tilted racetrack throat behind the lacquered outer rim.
    small=blend(base,p,.50)+[.065,.026]
    end=arr(-small[:,0],.745+.035*(small[:,1]-.70),small[:,1])
    surround=[]
    for t in [0.,.03,.1,.22,.37,.53,.68,.82,.925,.978,1.]:
        q=blend(near,end,t)
        q[:,0]+=.018*sin(pi*t)
        q[:,1]-=.014*sin(pi*t)
        q[:,2]-=.008*sin(pi*t)
        surround.append(q)
    grid('Quarter | induction scoop',surround,[black,lacquer,deep],2,loop=True,colors=[1,1,0,0,0,0,0,2,2,2])
    def floor(s,h):return arr(-s,.745+.035*(h-.70),h)
    panel('Quarter | duct back',floor,Polygon(small),deep,2,step=.007)
    fins=[]
    for h in seq(14,.67,.79):
        hit=Polygon(small).intersection(LineString([(.6,h),(.98,h)]))
        if hit.is_empty:continue
        c=A(hit.coords)
        fins.append(at(floor,c)+[0,.0015,0])
    bundles('Quarter | charge cooler',fins,.00094,black,2,6)
def filler():
    # Round in the tangent frame, on the passenger wing only.
    c=A([1.044,.151])
    origin=at(body,c)
    n=normal(body,*c)
    e1=unit(A([1.,0.,0.])-n*n[0])
    e2=np.cross(n,e1)
    def projected(u,v):
        p=body(u,v)-origin
        return arr(dot(p,e1),dot(p,e2),dot(p,n))
    t=seq(160,0,tau,True)
    uv=invert(projected,arr(.077*cos(t),.077*sin(t)),c+arr(.077*cos(t)+.026*sin(t),.063*sin(t)),(0,1),tol=1e-9)
    return shutline('Fuel | cap roll',body,uv,-1,True,.0031)
def doors(base):
    frontgap,door=shutline('Shut | door perimeter',body,door_outline(),r=.00445)
    winggap,cap=filler()
    side=base-frontgap-Polygon(at(side_uv,scoop_cut()))
    aperture=Polygon(at(side_uv,door_grip()))
    panel('Body | door leaf',body,door-aperture,paint,2,scale=(1.,1.24))
    panel('Body | flanks',body,side,paint,1,scale=(1.,1.41))
    panel('Body | flanks',body,side-winggap,paint,-1,scale=(1.,1.41))
    panel('Fuel | lid',body,cap,paint,-1,step=.0048)
    grip_assembly()
    ram_intake()


# ---- Mirrors. Swept housings, a small inset aspheric reflector, dark lower
# stays, and a separate indicator lens on each leading edge.
def mirror_contour():
    half=path((1.012,.95),[(1.012,.978),(1.001,.99),(.976,1.001)],
               [(.948,1.013),(.897,1.025),(.855,1.025)],
               [(.824,1.025),(.811,1.014),(.806,.992)],
               [(.802,.971),(.804,.932),(.809,.915)],
               [(.814,.895),(.824,.89),(.854,.89)],
               [(.883,.89),(.934,.894),(.968,.9)],
               [(.999,.905),(1.012,.928),(1.012,.95)],n=50,closed=True)
    return resample(half,192,True)
MIRROR_P=mirror_contour()
MC=A([.901,.949])
MIRROR_F=CubicSpline(seq(len(MIRROR_P),0,tau),np.vstack([MIRROR_P,MIRROR_P[0]]),bc_type='periodic')
def mirror_back(y,z):
    return arr(.246-.355*(y-.906)+.089*(z-.944),y,z)
def mirror_bulb(a,v):
    p=MIRROR_F(a)
    y,z=parts(p)
    c=cos(v)
    f=sin(v)
    Y=.886+(y-.886)*c**.965
    Z=.933+(z-.933)*c**(1.09+.53*smooth(.938,1.01,z))
    x0=mirror_back(y,z)[...,0]+.019
    X=lerp(x0,.464,f)
    return arr(X,Y,Z)
@functools.lru_cache(maxsize=1)
def mirror_xy():
    from scipy.interpolate import CloughTocher2DInterpolator
    a,g=np.meshgrid(seq(241,0.,tau,True),seq(74,0,pi*.5-.0001))
    p=mirror_bulb(a,g).reshape(-1,3)
    return CloughTocher2DInterpolator(p[:,1:],p[:,0])
def mirror_face(y,z):
    x=mirror_xy()(y,z)
    return arr(x,y,z)
def mirror_shell():
    p=MIRROR_P
    a=seq(len(p),0.,tau,True)
    def edge(d,x):return at(mirror_back,inset(p,d))+[x,0.,0.]
    # A clear part line between the outer shell and the rear bezel.
    scale=[(0.,.019),(0.,.017),(.00024,.0165),(.00093,.0159),(.00113,.0152),(.00116,.0143),
           (.00065,.0138),(.0001,.0131),(0.,.0123),(0.,.008),(.00045,.0045),(.00168,.0013),
           (.0037,-.0005),(.006,-.0011),(.0083,-.0005),(.0099,.0012),(.0105,.0049),(.0106,.011),
           (.0115,.012),(.013,.012),(.014,.013),(.015,.0147)]
    grid('Mirror | bezel and gasket',[edge(*q) for q in scale],[paint,lip,gasket,alloy,black],2,rev=True,loop=True,
         colors=[0,0,1,2,2,2,1,0,0,0,0,0,0,3,3,1,2,2,2,4,4])
    def backing(y,z):return mirror_back(y,z)+arr(.0118+.43*(y-.901)**2+.38*(z-.945)**2,0,0)
    def dimming(y,z):return mirror_back(y,z)+arr(.021,0,0)
    panel('Mirror | glass bed',dimming,Polygon(inset(p,.0097)),gasket,2,-1,.0045)
    panel('Mirror | aspheric lens',backing,Polygon(inset(p,.0143)),mirror,2,-1,.0029)
    u,g=np.meshgrid(a,seq(61,0,pi*.5-.004))
    pts=mirror_bulb(u,g)
    grid('Mirror | silver cap',pts,paint,2,loop=True)
    cap=np.vstack([pts[-1],[[.464,.886,.933]]])
    ids=np.arange(len(a))
    obj('Mirror | crown',cap,arr(ids,np.roll(ids,-1),len(a)),paint,2)
    # The underside of the indicator nest is satin and the leading blade
    # has a gloss-black outer edge.
    base=path((.813,.914),[(.833,.906),(.886,.909),(.92,.912)],
              [(.971,.916),(.99,.932),(.991,.941)],
              [(.992,.946),(.988,.949),(.978,.949)],
              [(.941,.949),(.844,.946),(.819,.941)],
              [(.813,.94),(.811,.93),(.813,.914)],n=.0019,closed=True)
    lensface('Mirror | dark saddle',mirror_face,base,black,2,z=.0038,depth=.006,bev=.002,step=.00235)
    lens=path((.82,.927),[(.858,.927),(.911,.927),(.965,.931)],
              [(.977,.933),(.983,.938),(.979,.941)],
              [(.977,.943),(.938,.942),(.923,.942)],
              [(.887,.941),(.839,.94),(.824,.938)],
              [(.819,.936),(.818,.93),(.82,.927)],n=.00175,closed=True)
    lensface('Mirror | repeater',mirror_face,lens,lacquer,2,z=.0056,depth=.005,bev=.001,step=.0023)
    y=seq(72,.827,.97)
    tube('Mirror | repeater guide',mirror_face(y,.934+.003*smooth(.88,.97,y))+[.006,0,0],.001,titanium,2,n=8)
def mirror_stem():
    # Offset airfoil section. The lowest band penetrates the sheet and the
    # neck flows into the indicator housing.
    a=seq(88,0,tau,True)
    def section(x,y,z,l,r,tilt):
        fs=sgpow(sin(a),.8)
        fc=sgpow(cos(a),.82)
        return arr(x+fc*l-.004*fs,y+fs*r*sin(tilt),z-fs*r*cos(tilt))
    spans=[(.453,.795,.819,.060,.051,.661),(.449,.827,.837,.059,.051,.681),
           (.447,.839,.845,.058,.049,.694),(.446,.842,.847,.057,.048,.711),
           (.445,.844,.848,.056,.046,.721),(.443,.847,.85,.055,.044,.731),
           (.437,.855,.856,.053,.043,.767),(.428,.864,.863,.052,.041,.821),
           (.419,.87,.874,.051,.037,.886),(.41,.876,.885,.052,.036,.972),
           (.401,.884,.894,.055,.04,1.052),(.395,.891,.901,.057,.044,1.132),
           (.388,.898,.907,.059,.046,1.198),(.381,.902,.914,.059,.048,1.289),(.372,.905,.926,.055,.046,1.487)]
    pts=[section(*q) for q in spans]
    grid('Mirror | swept stay',pts,[gasket,black,carbon],2,loop=True,
         colors=[0,0,0,2,1,1,1,1,1,1,1,1,1,1])
    for idx in [0,-1]:
        cap=pts[idx];ids=np.arange(len(cap))
        obj('Mirror | stay closure',np.vstack([cap,np.mean(cap,axis=0)]),arr(len(cap),ids,np.roll(ids,-1)),black,2,idx==0)
    tube('Mirror | hinge line',pts[10],.00097,gasket,2,n=8,loop=True,axis=(0,1,1))


# ---- Frit, perimeter seals and parked aero wipers
def lifted(fun,amount,sg=1):
    def f(u,v):return fun(u,v)+normal(fun,u,v,sg)*amount
    return f
def frit(name,fun,outline,border,width=.001,shade=None,side=0):
    p=Polygon(outline)
    q=p.buffer(-border,quad_segs=16)
    if q.is_empty:raise ValueError(name)
    panel(name+' | ceramic edge',lifted(fun,-.0007),p-q,lacquer if shade is None else shade,side,step=.0067)
    # Broken transition around the print. Each dot is a short bevelled
    # octagon with a little variation of pitch at the corners.
    if HI:
        all_pts=[];all_fs=[];index=0
        for j,r in enumerate([width,width*.72,width*.485]):
            curve=q.buffer(-.0012-.0023*j,quad_segs=24).exterior
            count=round(curve.length/.0033)
            centers=resample(A(curve.coords)[:-1],count,True)
            v=oval(0,0,r*.857,r*.857,7)
            spots=centers[:,None,:]+v[None]
            points=at(lifted(fun,-.00068),spots)
            f=A([[0,1,2],[0,2,3],[0,3,4],[0,4,5],[0,5,6]])
            faces=f[None]+np.arange(count)[:,None,None]*7+index
            all_pts.append(points.reshape(-1,3))
            all_fs.append(faces.reshape(-1,3))
            index+=count*7
        obj(name+' | ceramic fade',np.vstack(all_pts),np.vstack(all_fs),gasket,side,shade=False)
def glazing():
    # The exterior element and the privacy edge are independent surfaces.
    for label,ua,ub,m,rad,width in [('Windscreen',.246,CF,glass,.057,.018),
                             ('Backlight',-1.635,-.82,canopy,.036,.024)]:
        border=box(ua,-.532,ub,.532)
        q=rounded(.5*(ua+ub),0.,ub-ua-.0024,1.061,rad,27,132)
        panel('Glass | '+label,cap_fun,Polygon(q),m)
        panel('Glass | '+label+' reveal',cap_fun,border-Polygon(q),gasket,step=.0056)
        tube('Glass | '+label+' compression seal',at(cap_fun,q),.00206,gasket,n=10,loop=True)
        frit(label,cap_fun,q,width,.00102)
    # sliding roof panel and its embedded surround
    q=rounded(-.355,0.,.921,1.029,.093,35,144)
    edge=Polygon(q)
    trim=box(-.82,-.532,.246,.532)
    panel('Roof | perimeter band',cap_fun,trim-edge,lacquer,step=.007)
    panel('Roof | panoramic pane',cap_fun,edge,roof)
    rings('Roof | double seal',cap_fun,q,[(-.0021,-.0007),(-.00135,.00082),(-.0007,.00122),
          (.00055,.0013),(.0012,.00104),(.00205,-.00039)],gasket)
    frit('Roof',cap_fun,q,.0205,.00082)
    # Rear quarter-light and frameless drop pane divided by the slim blade.
    q=qwindow_uv()
    # A triangular chart at each end turns the converging rails into
    # one apex, avoiding a row of coincident points in the corner.
    bounds=Polygon([(GLEFT,0.),(GRIGHT,0.),(GRIGHT-.092,.4),(GLEFT+.389,.4)])
    window=Polygon(q)
    uv,tri=triangulate(bounds-window,SPACING,scale=(1.,.88))
    x,h=parts(uv)
    weight=np.minimum(1.,np.minimum((x-GLEFT)/.389,(GRIGHT-x)/.092))
    h=np.where(weight<1e-7,.21,h/np.maximum(weight,1.e-8))
    normals=normal(quarter,np.clip(x,GLEFT+.00015,GRIGHT-.00015),h)
    obj('Body | cant rail and sail',quarter(x,h),tri,paint,2,normals=normals)
    f=Polygon(quarter_window())
    divider=LineString([(-.486,.886),(-.584,1.231)])
    p=resample(A(f.intersection(divider).coords),86)
    bladepath=quarter_uv(p)
    sep=LineString(bladepath).buffer(.00415,cap_style='square')
    for i,pane in enumerate(parts_polygon(window-sep)):
        label='Quarter light' if pane.centroid.x<-.5 else 'Door glass'
        panel('Glass | '+label,quarter,pane,canopy,2)
        frit(label,quarter,A(pane.exterior.coords)[:-1],.011,.00077,side=2)
    panel('Glass | pillar blade',quarter,window&sep,lacquer,2,step=.003)
    tline=at(quarter,bladepath)
    tube('Glass | edge cap',tline,.00354,lacquer,2,n=10,axis=(0,1,0))
    tube('Glass | drop pane bead',off(quarter,bladepath+[.0037,0],.00168),.00118,gasket,2,n=8)
    # Polished black waist guide with a dark rubber centre channel.
    frame=window-window.buffer(-.0104,quad_segs=18)
    panel('Glazing | daylight opening',lifted(quarter,.0014),frame,gasket,2,step=.0049)
    tube('Glazing | flocked channel',at(quarter,q),.0026,black,2,loop=True,n=10)
    tube('Glazing | fine bright edge',off(quarter,q,.00206),.00105,titanium,2,loop=True,n=8)
    wseal=A(window.buffer(-.0088,quad_segs=18).exterior.coords)[:-1]
    tube('Glazing | pinch bead',off(quarter,wseal,.00145),.00125,lacquer,2,loop=True,n=8)
    triangle_sail=Polygon([(.513,.33),(.544,.216),(.706,.294),(.706,.42),(.5,.42)])&window
    panel('Glazing | sail insert',lifted(quarter,.0016),triangle_sail,black,2,step=.0054)
    y=seq(140,-.514,.514)
    lines=[off(cap_fun,arr(u+.009*(y/.532)**2,y),-.00134) for u in seq(16,-1.581,-.868)]
    bundles('Backlight | heated filaments',lines,.000285,carbon,0,n=5,axis=(0,0,1.))
    for side in [-1,1]:
        u=seq(85,-1.601,-.854)
        tube('Backlight | collector',off(cap_fun,arr(u,.509*side),-.00124),.00113,black,n=7)
    wipers()
    intake_vanes()

# Engine comb. Each vane has a rounded satin leading edge, dark web, and
# flat bright apex. The narrow channels continue well under the rear lip.
def intake_vanes():
    a,b=CR,-1.635
    def vent(u,v):
        t=(u-a)/(b-a)
        x,y,z=parts(cap_fun(u,v))
        rear_height=.938-.008*(v/.532)**2
        return arr(x,y,lerp(rear_height,cap_fun(b,v)[...,2],t)+.002*sin(pi*t))
    def core(u,v):
        x,y,z=parts(vent(u,v))
        return arr(x,y,z-.047-.004*smooth(a,b,u))
    patch('Engine lid | recessed screen',core,seq(38,a,b),seq(180,-.532,.532),deep)
    u=seq(65,a,b)
    v=seq(170,-.532,.532)
    # Continuous flanges along both sail panels and at the screen foot.
    grid('Engine lid | sail channel',[
        cap_fun(u,.532),vent(u,.531)+[0.,0.,.00065],vent(u,.526),
        vent(u,.523)-[0.,0.,.002],core(u,.522)],black,2,rev=True)
    grid('Engine lid | screen base',[
        vent(b,v),vent(b-.003,v),vent(b-.005,v)-[0,0,.0006],
        vent(b-.006,v)-[0,0,.002],core(b-.01,v)],gasket)
    grid('Engine lid | rear dam',[
        vent(a,v)+[0,0,.0047],vent(a+.006,v)+[0,0,.0037],
        vent(a+.008,v)-[0,0,.003],core(a+.009,v)],black,rev=True)
    tube('Engine lid | screen ferrule',vent(b-.0026,v),.00159,titanium,n=9)
    tube('Engine lid | outboard lip',vent(u,.527),.00154,titanium,2,n=8)
    bundles('Engine lid | internal spars',[core(x,v)+[0,0,.007] for x in seq(5,a+.022,b-.021)],.00148,black,n=6)
    # Small fillets at the crown guide a thin silver reflection.
    section=A([(-.0033,-.044),(.0033,-.044),(.0033,-.0055),(.0033,-.0035),
               (.00319,-.0022),(.00292,-.00114),(.0024,-.00044),(.00177,-.0001),
               (.00128,0),(-.00128,0),(-.00177,-.0001),(-.0024,-.00044),
               (-.00292,-.00114),(-.00319,-.0022),(-.0033,-.0035),(-.0033,-.0055)])
    colors=[0,0,0,1,1,2,2,2,2,2,2,1,1,1,0,0]
    u=seq(49,a+.002,b-.004)[:,None]
    v=np.arange(1,13)[:,None,None]*.04232-.0171
    t=(u-a)/(b-a)
    dy,h=parts(section)
    for i in range(12):
        base=vent(u,v[i]+dy)
        q=base+arr(0,0,h+.0024+.0007*sin(pi*t)-.003*t**32)
        grid('Engine lid | vane %02d'%(i+1),q,[black,titanium,alloy],2,loop=True,
             mi=np.tile(colors,len(q)-1))
        for j,p in enumerate((q[0],q[-1])):
            ids=np.arange(len(section))
            f=arr(len(section),ids,np.roll(ids,-1))
            obj('Engine lid | vane end',np.vstack([p,np.mean(p,axis=0)]),f,black,2,j==0,False)
    aerofoil()
def foil_plan():
    half=path((-1.849,0.),[(-1.849,.188),(-1.835,.385),(-1.811,.518)],
              [(-1.796,.599),(-1.776,.672),(-1.771,.715)],
              [(-1.769,.731),(-1.777,.737),(-1.794,.734)],
              [(-1.887,.719),(-1.994,.687),(-2.035,.595)],
              [(-2.089,.476),(-2.111,.25),(-2.111,.0)],n=.0034)
    return ccw(np.vstack([half,half[-2:0:-1]*[1.,-1.]]))
def foil_top(x,y):
    s=(y/.735)**2
    t=(-x-1.849+.070*s)/(.262-.051*s-.037*s*s)
    return arr(x,y,.944-.0093*s+.018*t+.011*t**4+.0017*sin(pi*t))
def foil_bottom(x,y):
    x,y,z=parts(foil_top(x,y))
    s=(y/.735)**2
    t=(-x-1.849+.070*s)/(.262-.051*s-.037*s*s)
    depth=.0168+.015*(1.-.67*s)*smooth(-.12,.45,t)*smooth(1.02,.57,t)
    return arr(x,y,z-depth)
def aerofoil():
    p=foil_plan()
    q=.0084
    inner=inset(p,q)
    step=.004 if HI else .006
    panel('Spoiler | pressure face',foil_top,Polygon(inner),paint,step=step)
    panel('Spoiler | suction face',foil_bottom,Polygon(inner),lip,sg=-1,step=step)
    levels=[(1.,0),(.766,.007),(.53,.026),(.31,.061),(.141,.114),(.046,.191),
            (.004,.299),(0.,.61),(.026,.734),(.095,.831),(.221,.906),
            (.376,.95),(.559,.981),(.753,.996),(1.,1.)]
    rows=[]
    for shrink,t in levels:
        s=inset(p,q*shrink)
        rows.append(blend(at(foil_bottom,s),at(foil_top,s),t))
    grid('Spoiler | rolled perimeter',rows,[lip,paint],loop=True,colors=[0]*5+[1]*(len(rows)-6))
    tube('Spoiler | lower fold',rows[3],.00068,titanium,n=8,loop=True,axis=(0,0,1))
    # The stop strip is bedded into the swept root, under the rolled edge.
    def stop(y,z):
        uv=invert(deck,arr(y,z),arr(-1.949+(z-.932)*.72,y/.5),axes=(1,2),tol=.0000001)
        return at(deck,uv)
    half=path((0.,.921),(.253,.921),[(.262,.921),(.264,.922),(.267,.926)],
              (.274,.936),[(.276,.939),(.275,.942),(.271,.942)],(0.,.942),n=.00165)
    c=reflect_loop(half)
    lensface('Stop | painted bezel',stop,c,paint,0,-1,.007,.00295,.0014,.0026)
    c=reflect_loop(path((0.,.923),(.254,.923),[(.26,.923),(.262,.924),(.265,.928)],
             (.271,.9365),[(.272,.938),(.272,.940),(.268,.940)],(0.,.940),n=.0016))
    lensface('Stop | recess',stop,c,lacquer,0,-1,.002,.00358,.0012,.0024)
    p=reflect_loop(path((0.,.9254),(.254,.9254),[(.259,.9254),(.26,.926),(.262,.929)],
             (.267,.936),[(.268,.937),(.267,.9379),(.264,.9379)],(0.,.9379),n=.0016))
    lensface('Stop | red envelope',stop,p,ruby,0,-1,.002,.00476,.00074,.0019)
    s,z=np.meshgrid(seq(155,-.256,.256),[.9285,.93175,.935])
    tiny_facets('Stop | fresnel array',zshift(stop,-.00484),arr(s.ravel(),z.ravel()),(.00172,.00168),.00052,red,k=-1)
    y=seq(131,-.26,.26)
    tube('Stop | light guide',stop(y,.9366)-[.00488,0,0],.0005,red,n=8)

def wipers():
    # Lower edge seal and the flush cowl
    v=seq(234,-.532,.532)
    rows=[]
    for d,z in [(-.006,-.005),(-.004,.0008),(.003,.0024),(.009,.0034),(.015,.0026),(.019,-.00036)]:
        rows.append(off(cap_fun,arr(CF-d,v),z))
    grid('Screen | lower rubber',rows,gasket)
    # Tapered low-profile arms with separate blades and pivot shoes.
    for side in [-1,1]:
        t=seq(119)
        v=side*(.015+.423*t)
        u=CF-.0165-.0095*sin(pi*t)-.011*t
        uv=arr(u,v)
        a=normal(cap_fun,*parts(uv))
        b=unit(cap_fun(u+.0001,v)-cap_fun(u-.0001,v))
        shoe=at(cap_fun,uv)
        section=[(.0045,.0006),(.0054,.002),(.0041,.0055),(.0045,.009),(.002,.0113),
                 (-.002,.0108),(-.0058,.007),(-.006,.0035),(-.004,.0006),(.0,.0001)]
        pts=[shoe+dx*b*.813+dy*a*.57 for dx,dy in section]
        grid('Screen | aero blade',pts,[gasket,black],rev=(side<0),across=True,colors=[0,0,1,1,1,1,0,0,0,0])
        arm=path((CF-.0075,side*.042),[(CF-.008,side*.133),(CF-.013,side*.204),(CF-.03,side*.251)],n=67)
        p=off(cap_fun,arm,.0077)
        tube('Screen | wiper arm',p,.00281,black,n=9,axis=(0,0,1.),ry=.0042)
        foot=rounded(CF-.012,.045*side,.021,.051,.008,8,7)
        medallion('Screen | pivot shoe',cap_fun,foot,gasket,0,1,.0081,.0014,.011,.0043)
        shoe=rounded(CF-.031,.251*side,.017,.037,.005,7,7)
        medallion('Screen | blade clip',cap_fun,shoe,black,0,1,.0096,.0014,.008,.0043)


# ---- Rear fascia, transverse optic and individual raised lettering
def reflect_loop(half):
    return ccw(np.vstack([half,half[-2:0:-1]*[-1.,1.]]))
def swept_lens(s):
    a=abs(s)
    return s+np.sign(s)*.127*smooth(.60,.991,a)**2
def tail_cut():
    p=path((0.,.794),(.936,.794),[(.947,.794),(.946,.789),(.937,.781)],
           [(.904,.749),(.9,.709),(.859,.692)],
           [(.815,.675),(.553,.673),(.515,.673)],
           [(.493,.673),(.485,.684),(.471,.695)],
           [(.469,.698),(.459,.698),(.453,.698)],(0.,.698),n=.0045)
    p=reflect_loop(p)
    p[:,0]=swept_lens(p[:,0])
    return p
def tail_base(s,h):
    x,y,z=parts(rear(swept_lens(s),h))
    # Keep the upper lens carrier tucked underneath the silver overhang.
    return arr(x+.0048-.002*bell(h,.752,.024),y,z)
def light_bar(s,h):
    x,y,z=parts(tail_base(s,h))
    return arr(x-.0059-.0042*bell(h,.764,.012),y,z+.0046*smooth(.45,.821,abs(s)))
def rear_lamps():
    p=tail_cut()
    ring_x('Tail | shut and return',rear,p,[(0.,0.),(.0011,-.0001),(.0021,-.00063),(.0028,-.00147),(.00325,-.0032),(.0033,-.0058),(.0036,-.008),(.0042,-.01)],
           [paint,lip,gasket,lacquer],0,-1,[0,0,0,1,2,2,3])
    p=inset(p,.00315)
    s=seq(841,-1.15,1.15)
    p[:,0]=np.interp(p[:,0],swept_lens(s),s)
    panel('Tail | monolithic carrier',tail_base,Polygon(p),lacquer,0,-1,step=.0037)
    # Lower red-black separator and plaque on the smoked carrier.
    face=path((0.,.700),(.453,.7),[(.471,.7),(.478,.698),(.487,.713)],(.502,.744),
              [(.505,.748),(.499,.749),(.49,.749)],(0.,.749),n=.005)
    lensface('Tail | nameplate',tail_base,reflect_loop(face),black,0,-1,.006,.002,.0015)
    s=seq(201,-.475,.475)
    tube('Tail | plaque highlight',tail_base(s,.7032)-[.0024,0,0],.00129,titanium,n=9)
    tube('Tail | plaque lower bead',tail_base(s,.70155)-[.0013,0,0],.00115,lacquer,n=9)
    # The outer lower clear lenses climb back to the upper light guide.
    step=path((.487,.702),[(.497,.679),(.506,.678),(.539,.678)],
        [(.672,.68),(.776,.68),(.85,.695)],
        [(.9,.705),(.91,.751),(.938,.790)],(.864,.790),
        [(.851,.751),(.842,.723),(.797,.717)],[(.688,.705),(.617,.708),(.497,.707)],
        [(.489,.707),(.486,.705),(.487,.702)],n=.0026,closed=True)
    lensface('Tail | turn chamber',tail_base,step,smoke,2,-1,.009,.00315,.0028,.004)
    hook=path((.504,.698),[(.507,.691),(.519,.69),(.542,.69)],
              [(.642,.691),(.764,.69),(.815,.702)],
              [(.869,.713),(.865,.758),(.884,.787)],(.868,.787),
              [(.853,.754),(.85,.727),(.803,.717)],[(.703,.705),(.626,.704),(.514,.704)],
              [(.508,.704),(.501,.703),(.504,.698)],n=.0025,closed=True)
    lensface('Tail | light pipe',tail_base,hook,titanium,2,-1,.004,.00512,.0016,.003)
    for j in range(4):
        p=path((.514,.698-j*.0034),[(.644,.697-j*.0033),(.818,.699-j*.0032),(.841+j*.009,.722-j*.0015)],
               [(.865+j*.008,.744),(.86+j*.01,.763),(.878+.011*j,.788)],n=.005)
        tube('Tail | prismatic turn flute',at(tail_base,p)-[.00531-j*.00043,0,0],.00092 if j==0 else .00069,alloy if j==0 else carbon,2,n=8)
    reverse=path((.501,.716),[(.569,.716),(.735,.718),(.78,.725)],
                 [(.803,.728),(.82,.733),(.833,.746)],
                 [(.76,.737),(.621,.734),(.505,.733)],(.501,.716),n=.003,closed=True)
    lensface('Tail | reversing optic',tail_base,reverse,smoke,2,-1,.007,.0033,.00165,.003)
    t=seq(85,.513,.818)
    tube('Tail | reverse wire',tail_base(t,.7243+.011*(t/.818)**5)-[.00396,0,0],.00137,titanium,2,n=7)
    lashes=[tail_base(s,seq(2,.722+.008*(s/.818)**5,.729+.008*(s/.818)**5))-[.00352,0,0] for s in seq(44,.515,.786)]
    bundles('Tail | collimators',lashes,.00061,carbon,2,n=6)
    # Lens layers. Their tips sweep into the rear quarter.
    outer=path((0.,.75),(.657,.7505),[(.787,.7505),(.841,.753),(.86,.776)],
               [(.863,.78),(.858,.7815),(.852,.7815)],(.0,.7815),n=.004)
    lensface('Tail | dark garnet shell',light_bar,reflect_loop(outer),ruby,0,-1,.024,-.001,.004,.0034)
    inner=path((0.,.757),(.653,.7575),[(.766,.7575),(.828,.757),(.849,.773)],
               [(.842,.775),(.71,.773),(.615,.773)],(0.,.773),n=.0037)
    lensface('Tail | prismatic red field',light_bar,reflect_loop(inner),red,0,-1,.007,.001,.0023,.0033)
    hot=path((0.,.7633),(.636,.7633),[(.749,.7633),(.812,.7623),(.831,.768)],
            [(.792,.7685),(.728,.7678),(.648,.7677)],(0.,.7677),n=.0032)
    lensface('Tail | continuous red signature',light_bar,reflect_loop(hot),tail,0,-1,.003,.0019,.0008,.0028)
    s=seq(212,-.814,.814)
    tube('Tail | upper optic glint',light_bar(s,.7715)-[.00135,0,0],.00063,ruby,n=8)
    line=at(tail_base,path((.503,.748),(.483,.702),n=.003))-[.0045,0,0]
    tube('Tail | waist joint',line,.00144,gasket,2,n=7)
    h=seq(21,.748,.783)
    tube('Tail | light joint',light_bar(.498,h)-[.0011,0,0],.00057,ruby,2,n=7)
def wordmark():
    # Typeset in millimetres. Wide squared glyphs with a single return on R.
    shapes={}
    shapes['S']=Polygon(path((38.,23.),(5.5,23.),[(2.,23.),(0.,21.),(0.,17.8)],(0.,14.1),
        [(0.,11.),(1.7,9.2),(5.7,9.2)],(30.7,9.2),[(32.9,9.2),(32.9,4.4),(30.6,4.4)],
        (0.,4.4),(0.,0.),(32.2,0.),[(36.2,0.),(38.,2.),(38.,5.4)],(38.,8.5),
        [(38.,11.5),(35.9,13.7),(32.6,13.7)],(7.6,13.7),[(4.8,13.7),(4.8,18.6),(7.6,18.6)],
        (38.,18.6),(38.,23.),closed=True,n=8))
    shapes['T']=Polygon([(0,23),(38,23),(38,18.5),(22,18.5),(22,0),(16,0),(16,18.5),(0,18.5)])
    shapes['E']=Polygon([(0,0),(38,0),(38,4.5),(5.8,4.5),(5.8,9.45),(34.6,9.45),(34.6,13.7),
                         (5.8,13.7),(5.8,18.55),(38,18.55),(38,23),(0,23)])
    shapes['I']=box(16.,0.,22.,23.)
    shapes['N']=Polygon([(0,0),(5.7,0),(5.7,16.8),(31.8,0),(38,0),(38,23),
                         (32.3,23),(32.3,6.35),(6.6,23),(0,23)])
    shapes['R']=Polygon(path((0.,0.),(5.75,0.),(5.75,8.2),(24.6,8.2),(32.2,0.),(39.2,0.),(31.,8.6),
                         [(36.,8.6),(38.,10.4),(38.,14.4)],(38.,17.9),
                         [(38.,21.6),(35.6,23.),(32.,23.)],(0.,23.),(0.,0.),closed=True,n=9),
                        [rounded(18.9,15.67,26.2,5.85,1.55,9)])
    return [(shapes[c],x) for c,x in zip('STEINER',[-277.5,-187.,-95.75,-19.,57.,148.6,239.25])]
def turbo_script():
    # Drawn from the rear elevation. Keep all the counters open, including
    # the two small ovals on the connected italic script.
    nine=Polygon(path((-.7,0.),[(11.,.3),(28.,5.1),(43.,12.2)],[(59.,20.6),(60.,30.),(42.5,30.)],
        [(29.,30.),(10.,22.4),(10.,16.)],[(10.,10.),(21.,10.2),(29.,12.2)],
        [(21.,7.3),(8.6,3.),(-.7,0.)],closed=True,n=16),
        [path((23.,17.),[(21.,20.4),(32.5,26.45),(38.9,26.0)],[(50.,25.),(36.,15.1),(27.4,15.)],
              [(24.5,14.9),(23.2,15.7),(23.,17.)],closed=True,n=10)])
    zero=Polygon(path((101.,1.4),[(117.,1.4),(141.,15.),(141.,24.6)],[(141.,33.),(120.,30.9),(110.,25.2)],
        [(92.,16.),(83.5,1.4),(101.,1.4)],closed=True,n=20),
        [path((107.,5.95),[(96.,6.),(114.,25.5),(125.,25.5)],[(137.,25.5),(119.,5.95),(107.,5.95)],closed=True,n=18)])
    t=Polygon([(151.,2.5),(162.,2.5),(188.,25.),(205.2,25.),(211.,30.),(160.,30.),(154.,25.),(176.4,25.)])
    ur=Polygon(path((190.5,18.7),(200.6,18.7),(189.3,9.1),
        [(185.5,5.9),(191.5,4.45),(199.,9.42)],(211.,18.7),(221.2,18.7),(209.5,8.9),
        [(205.6,5.6),(212.1,5.33),(218.,8.65)],(230.7,18.7),(240.,18.7),(237.7,16.3),
        [(241.6,18.1),(249.9,20.1),(254.4,18.45)],(249.2,13.5),
        [(244.3,14.6),(239.6,13.52),(234.3,10.8)],(223.1,2.),(212.7,2.),(215.68,4.26),
        [(209.7,2.08),(197.3,-.12),(195.75,4.34)],
        [(187.1,1.1),(169.2,.3),(178.8,8.92)],(190.5,18.7),closed=True,n=12))
    b=Polygon(path((240.7,2.),(250.,2.),(252.,3.35),[(260.,-.8),(288.,7.6),(288.,15.23)],
        [(288.,20.7),(275.7,19.23),(268.,17.5)],(281.4,30.),(271.5,30.),(240.7,2.),closed=True,n=15),
        [path((258.65,7.4),[(258.,9.3),(266.5,15.6),(274.45,15.3)],
          [(283.65,14.8),(266.2,4.95),(260.,6.16)],[(259.,6.2),(258.75,6.65),(258.65,7.4)],closed=True,n=11)])
    o=Polygon(path((297.,1.63),[(316.,1.6),(340.,19.42),(315.3,19.3)],[(293.,19.3),(275.,1.63),(297.,1.63)],closed=True,n=21),
        [path((300.6,5.79),[(292.,5.7),(304.,15.5),(312.2,15.25)],[(321.,15.),(308.,5.79),(300.6,5.79)],closed=True,n=16)])
    return [(nine,0.),(nine,43.55),(zero,0.),(t,0.),(ur,0.),(b,0.),(o,0.)]
def cast_letter(name,shape,fun,m,depth,bev):
    # One smooth raised casting with a radiused perimeter, a flat face, and
    # reversed walls around every counter.
    poly=sh.orient_polygons(shape)
    top=poly.buffer(-bev,join_style='round',quad_segs=6).simplify(.0000024,preserve_topology=True)
    if top.is_empty:raise ValueError(name)
    panel(name+' | face',lifted(fun,depth),top,m,0,1,step=.00124)
    for g in parts_polygon(top):
        g=sh.orient_polygons(g)
        for curve in [g.exterior,*g.interiors]:
            p=A(sh.segmentize(curve,.0014).coords)[:-1]
            p=p[vlen(p-np.roll(p,1,0))>1.e-7]
            a=.916*metric_left(fun,p)
            a=(p-safe_return(p,-bev*a))/bev
            q=[off(fun,p-bev*a,-.00061),off(fun,p-bev*a,depth-bev)]
            for angle in seq(4,0.,pi*.5)[1:]:
                q.append(off(fun,p-bev*cos(angle)*a,depth-bev+bev*sin(angle)))
            grid(name+' | micro bevel',q,m,loop=True)
def rear_lettering():
    from shapely import affinity
    def letters(s,z):return tail_base(-s,z)-[.002,0,0]
    def script(s,z):return rear(-s,z)
    bright=mat('Plaque | white alloy',(.85,.86,.89),.5,.227,.14,emit=(.81,.81,.89,.181))
    black_ink=mat('Script | enamel',(.00155,.0017,.002),.1,.277,.01,spec=.085)
    for i,(p,shift) in enumerate(wordmark()):
        p=affinity.scale(affinity.translate(p,xoff=shift),.001145,.001145,origin=(0,0))
        p=affinity.translate(p,yoff=.7111)
        cast_letter('Emblem | '+str(i+1)+' '+('STEINER'[i]),p,letters,bright,.0051,.00069)
    for i,(p,shift) in enumerate(turbo_script()):
        p=affinity.scale(affinity.translate(p,xoff=shift-162.7),.001145,.001134,origin=(0,0))
        p=affinity.translate(p,yoff=.619)
        cast_letter('Script | '+str(i+1),p,script,black_ink,.00254,.0004)


# ---- Rear valance and the two genuinely open, double-walled outlets.
def valance_edge():
    return path((0.,.347),(.434,.347),[(.542,.347),(.572,.333),(.603,.271)],
                [(.629,.218),(.644,.158),(.65,.152)],
                [(.658,.146),(.676,.15),(.694,.151)],
                [(.867,.155),(1.065,.157),(1.14,.146)],
                [(1.178,.14),(1.21,.14),(1.26,.139)],n=.0038)
def valance_region():
    return Polygon(np.vstack([valance_edge(),[[1.26,.09],[0.,.09]]]))
def corner_vent():
    return ccw(path((.68,.319),(.943,.328),
        [(.972,.325),(.979,.294),(.978,.256)],
        [(.977,.216),(.97,.199),(.961,.191)],
        [(.939,.172),(.84,.167),(.779,.167)],
        [(.752,.167),(.736,.177),(.728,.194)],
        [(.704,.245),(.692,.284),(.68,.319)],n=.0028,closed=True))
def rear_apron():
    return bumper_poly(-1)-sh.union_all([Polygon(tail_cut()),valance_region(),Polygon(corner_vent())])
def diffuser(s,h):
    x,y,z=parts(rear(s,h))
    q=abs(s)
    r=sqrt(((q-.431)/.128)**2+((h-.224)/.084)**2)
    elbow=smooth(.347,.313,h)*smooth(.123,.149,h)*smooth(.641,.533,q)
    face=.009+.032*bell(h,.241,.05)*smooth(.38,.216,q)
    face-=.034*smooth(1.56,.924,r)
    face-=.011*bell(h,.149,.011)*smooth(.34,.223,q)
    return arr(x+face*elbow,y,z-.016*bell(q,.43,.162)*smooth(.197,.126,h))
def exhaust_profile(t,cx=.431,cz=.224,rx=.13,rz=.085):
    return arr(cx+rx*cos(t),cz+rz*sin(t))
def centre_cut():
    p=rounded(0.,.235,.521,.096,.012,14,48)
    p[:,0]*=1.-.067*smooth(.186,.284,p[:,1])
    return p
def valance():
    # The dark moulding and the undertray share a compressed lower rolled edge.
    t=seq(180 if HI else 136,0,tau,True)
    p=exhaust_profile(t)
    centre=centre_cut()
    shape=valance_region()&bumper_poly(-1)
    shape=shape-Polygon(p)-Polygon(centre)
    panel('Valance | sculpted diffuser',diffuser,shape,black,2,-1,.0039 if HI else .005)
    edge=valance_edge()
    edge=edge[edge[:,0]<1.223]
    tube('Valance | fine waist',at(rear,edge)-[.0005,0,0],.0025,gasket,2,n=10)
    part=offset_open(edge,.0025)
    tube('Valance | rolled upper hem',at(rear,part)-[.0009,0,0],.0015,lip,2,n=8)
    turn_under(-1)
    # Split central extraction channel.
    ring_x('Valance | central air slot',diffuser,centre,
           [(0.,.0),(.001,.0),(.0022,-.0006),(.003,-.0018),(.0037,-.005),(.0058,-.018),
            (.0079,-.039),(.0088,-.067),(.009,-.08)],[black,carbon,deep],0,-1,[0,0,1,1,0,0,2,2])
    panel('Valance | air slot depth',zshift(diffuser,.08),Polygon(inset(centre,.009)),deep,0,-1,.007)
    def keel(s,h):return arr(-2.171-.012*bell(h,.28,.017)-.008*bell(h,.19,.01),s,h)
    center_fin=rounded(0.,.234,.015,.104,.0035,9,14)
    lensface('Valance | centre fin',keel,center_fin,black,0,-1,.135,0.,.00345,.0028)
    # Gloss black bosses around the dual-wall exhausts, with true open holes.
    base=at(diffuser,p)
    def rim(rx,rz,x):
        y=.431+rx*cos(t)
        z=.224+rz*sin(t)
        return arr(-x+.137*(y-.431)-.087*(z-.224),y,z)
    first=rim(.121,.078,2.185)
    collar=[base,blend(base,first,.22),blend(base,first,.68),first,rim(.119,.076,2.18),rim(.117,.075,2.166)]
    grid('Exhaust | flared recess',collar,[black,gasket],2,rev=True,loop=True,colors=[0,0,0,0,1])
    steps=[(.1175,.0756,2.145),(.1178,.0759,2.169),(.1175,.0758,2.182),
        (.1169,.0753,2.19),(.1161,.0743,2.193),(.1145,.0728,2.195),(.1125,.071,2.1952),
        (.111,.0697,2.194),(.108,.067,2.19),(.105,.064,2.19),(.102,.0616,2.191),
        (.098,.0592,2.195),(.096,.0578,2.197),(.0948,.0567,2.1978),(.0938,.0556,2.1973),
        (.0924,.0546,2.196),(.0915,.0538,2.193),(.0906,.053,2.185),
        (.089,.051,2.157),(.087,.049,2.11),(.083,.047,2.038),(.078,.044,1.979)]
    q=[rim(*a) for a in steps]
    grid('Exhaust | black chrome outlet',q,[lacquer,titanium,chrome,black,deep,carbon],2,rev=True,loop=True,
         colors=[3,0,0,0,1,1,1,0,0,0,0,1,2,2,1,5,5,3,3,4,4])
    # A deep, dark end wall behind each bore, well clear of the rear wheels.
    def trap(y,z):return arr(-1.979+.137*(y-.431)-.087*(z-.224),y,z)
    panel('Exhaust | deep baffle',trap,Polygon(q[-1][:,1:]),deep,2,-1,.009)
    tube('Exhaust | rolled weld',rim(.0869,.049,2.111),.0008,carbon,2,7,True,axis=(-1,0,0))
def rear_corner():
    p=corner_vent()
    base=A([.84,.251])
    def row(scale,depth,shift=0.,raise_=0.):
        q=blend(base,p,scale)+[shift,raise_]
        return at(rear,q)+[depth,0,0]
    # The silver lower ramp and recessed black seat.
    outer=[row(*q) for q in [(1.,0.),(.985,.00035),(.966,.00095),(.943,.00255),(.905,.0071),
        (.862,.015),(.837,.021),(.816,.023),(.802,.0236),(.777,.024),(.734,.0245),(.725,.0255)]]
    grid('Valance | outboard duct',outer,[paint,lip,gasket,black],2,rev=True,loop=True,
         colors=[0,0,0,0,0,0,1,2,2,3,3])
    first=outer[-1]
    q=blend(base,p,.54)+[.016,.009]
    a=at(rear,q)+[.119,-.023,0]
    tray=[]
    s,h=parts(p)
    for v in [0,.009,.026,.072,.18,.34,.56,.754,.89,.961,1.]:
        pp=blend(first,a,v)
        pp[:,2]+=.014*sin(pi*v)*smooth(.283,.208,h)
        pp[:,1]-=.009*sin(pi*v)
        tray.append(pp)
    grid('Valance | extraction chute',tray,[black,carbon,deep],2,rev=True,loop=True,colors=[1,1,0,0,0,0,0,0,2,2])
    def inner(u,v):return rear(u,v)+[.119,-.023,0]
    panel('Valance | extraction back',inner,Polygon(q),deep,2,-1,step=.007)
    # Small interior turning ramp, well within the extraction chute.
    guide=[]
    t=seq(49,.786,.936)
    for z,d in [(.219,.088),(.226,.085),(.232,.082),(.239,.079),(.247,.079),
                (.254,.082),(.263,.09),(.274,.106),(.282,.121)]:
        guide.append(rear(t,z+.007*(t-.861))+[d,-.017,0])
    grid('Valance | internal turning ramp',guide,black,2,rev=True)
    # Reflex insert follows the rising break line. The internal catadioptric
    # field is geometry, so the facets survive export without a normal map.
    lens=ccw(path((.603,.347),[(.699,.349),(.811,.352),(.916,.357)],
        [(.951,.359),(.965,.347),(.971,.325)],
        [(.972,.321),(.971,.319),(.965,.318)],
        [(.933,.308),(.741,.299),(.649,.3)],
        [(.623,.3),(.618,.311),(.600,.34)],[(.598,.344),(.598,.347),(.603,.347)],n=.00175,closed=True))
    def reflex(s,h):
        x,y,z=parts(rear(s,h))
        return arr(x-.0034-.006*smooth(.676,.934,s),y,z)
    lensface('Reflector | floating frame',reflex,lens,lacquer,2,-1,.025,.0022,.0023,.0031)
    lens2=inset(lens,.0032)
    lensface('Reflector | garnet field',reflex,lens2,ruby,2,-1,.005,.0042,.0009,.00235)
    p=Polygon(lens2).buffer(-.0026)
    xx,yy=np.meshgrid(seq(100,.596,.971),seq(16,.298,.355))
    xx[::2]+=.001875
    points=arr(xx,yy)[sh.contains_xy(p,xx,yy)]
    tiny_facets('Reflector | corner cubes',zshift(reflex,-.00436),points,(.00181,.00171),.0014,[red,ruby],2,-1,
            pattern=np.tile([0,1,0,1],len(points)))
    for s in [.713,.72,.726]:
        tube('Reflector | parting',reflex(s,seq(13,.308,.344))-[.00582,0,0],.00069,ruby,2,n=7)
def bumper_fittings():
    for name,s,h,r,side in [('Parking sensor',.425,.503,.0125,2),('Lateral sensor',.705,.38,.0106,2),('Tow access',.548,.411,.027,-1)]:
        p=oval(s,h,r,r,80)
        lensface('Rear | '+name+' seat',rear,p,gasket,side,-1,.002,.00047,.00029,.0026)
        lensface('Rear | '+name,rear,inset(p,.00137),paint,side,-1,.002,.00111,.00066,.0026)


def sill_band(v,t):
    x0,x1=[np.interp(v,side_cut(k)[-65:,1],side_cut(k)[-65:,0]) for k in [-1,1]]
    return body(lerp(x0,x1,t),v)
def sills():
    # Boundary samples from the actual wheel openings keep the end
    # corners of the new pressing tucked into the folded wheel arch.
    t=seq(431 if HI else 301)
    def rails(sections):
        pts=[]
        for v,width in sections:
            p=sill_band(v,t)
            lift=width*smooth(0,.025,t)*smooth(1.,.973,t)
            pts.append(p+arr(0,lift,0))
        return pts
    upper=[(.7528,0.),(.7536,-.00015),(.7542,-.00047),(.7547,-.00135),
           (.7551,-.0035),(.7563,-.0035),(.7568,-.00144),(.7573,-.0007),
           (.7579,-.00029),(.7589,0.)]
    grid('Sill | split line',rails(upper),[paint,lip,gasket],2,colors=[0,0,1,1,2,2,1,0,0])
    q=[(v,0.) for v in seq(49,.7589,.8368)]
    grid('Sill | flared body blade',rails(q),paint,2)
    tube('Sill | crease',sill_band(.799,t)+[0,-.00006,0],.00054,lip,2,8)
    q=[(.8368,0.),(.8373,-.00014),(.8379,-.00055),(.83845,-.00147),
       (.8389,-.00254),(.8397,-.0026),(.8402,-.0009),(.8408,.0001),
       (.8416,.00044),(.8435,.00068),(.846,.0007),(.848,.0006),
       (.851,.00028),(.854,.0001),(.856,.00006),(.858,.0),(.8596,0.),(.861,0.)]
    grid('Sill | graphite lower lip',rails(q),[paint,lip,gasket,black],2,colors=[0,0,1,1,2,2]+[3]*11)


# The exterior shell finishes with a formed belly pan. The two relieved
# wheelhouse passages each follow the actual perimeter of the felt liners.
PAN_CUT={}
PAN_END={}
def turn_under(k):
    s=seq(368,0,end_cut(k)[-1,0])
    a=(front if k>0 else diffuser)(s,ZB[k])
    m=smoother(s[-1],.76,s)
    trim=smoother(s[-1]-.001,s[-1]-.135,s)
    d=.058 if k==1 else .078
    drop=.0031 if k==1 else .0049
    rows=[]
    for t,h in [(0,0),(.0135,.41),(.042,.74),(.106,.931),(.21,.994),(.46,1.),(1.,1.)]:
        rows.append(a+arr(-k*t*(d*trim+.001* (1.-trim)), -t*.024*(1-m)*trim,-h*drop))
    grid('Underbody | '+('chin return' if k>0 else 'diffuser roll'),rows,gasket,2,rev=k>0)
    PAN_END[k]=rows[-1]
def floor_shell(x,y):
    # Shallow outboard ribs, a relief for the tunnel, and rolled shields.
    a=abs(y)
    z=.1195+.006*bell(x,-1.49,.565)+.004*bell(x,1.096,.407)
    z+=.011*smoother(.198,.132,a)*smoother(1.843,1.268,abs(x))
    z-=.0029*bell(a,.394,.03)*smoother(1.838,1.58,abs(x))
    z-=.00195*bell(a,.587,.02)*smoother(.756,.652,abs(x))
    return arr(x,y,z)
def undertray():
    s=sill_band(.861,seq(431 if HI else 301))
    half=np.vstack([PAN_END[1],PAN_CUT[1],s[-2:0:-1],PAN_CUT[-1][::-1],PAN_END[-1][::-1]])
    rim=np.vstack([half,half[-2:0:-1]*[1,-1,1]])
    shape=Polygon(rim[:,:2])
    if not shape.is_valid: raise ValueError(sh.is_valid_reason(shape))
    xy,f=triangulate(shape,.012 if HI else .019)
    target=at(floor_shell,xy)
    e=np.roll(rim,-1,axis=0)-rim
    dist=cKDTree(rim[:,:2])
    # Use the exact edge height on each little hem, then settle into
    # the broad main contour a few centimetres inboard.
    i=dist.query(xy)[1]
    ids=arr(i,(i-1)%len(rim))
    g=rim[ids]
    v=e[ids]
    w=clamp(dot(xy[:,None,:]-g[:,:,:2],v[:,:,:2])/np.maximum(dot(v[:,:,:2],v[:,:,:2]),1.e-16))
    q=g+v*w[...,None]
    ds=vlen(xy[:,None,:]-q[...,:2])
    edge=q[np.arange(len(xy)),np.argmin(ds,axis=1)]
    d=ds.min(axis=1)
    target[:,2]=lerp(edge[:,2],target[:,2],smooth(0,.073,d))
    obj('Underbody | pressed aero shield',target,f,black,reverse=True)
    # Replaceable outboard protection strips and two transverse cover joints.
    for i,x in enumerate([-.726,.736]):
        y=seq(144,-.746,.746)
        tube('Underbody | shield joint',floor_shell(x+.036*abs(y)**2,y)-[0,0,.00015],.0017,gasket,n=7)
    for y in [.277,.394,.587,.723]:
        l=.689 if y>.52 else 1.601
        x=seq(198,-l,l)
        tube('Underbody | stiffening rib',floor_shell(x,y)-[0,0,.0002],.0046,gasket,2,n=10,axis=(0,1,0),ry=.00232)
    caps=[]
    for x in [-1.568,-.935,-.696,.718,1.485]:
        for y in ([.218,.455,.6,.742] if abs(x)<.81 else [.218,.455]):
            caps.append((x,y))
    for x,y in caps:
        p=oval(x,y,.0088,.0088,28)
        medallion('Underbody | captive stud',floor_shell,p,carbon,2,-1,z=.00195,bevel=.00095,depth=.003,spacing=.008)

def skin():
    side=(side_poly()&box(UR,0.,UF,.7528))-Polygon(lamp_cut())
    for k in [1,-1]:
        tag='Front' if k==1 else 'Rear'
        panel('Body | '+tag+' apron',ENDSURF[k],front_ducts() if k==1 else rear_apron(),paint,2,k,.73*SPACING)
        s=seq(275,0,SEAM[k][1])
        tube('Shut | '+tag+' bumper',SEAM[k][2](s),.0014,gasket,2,8)
        wheelhouse(k)
    doors(side)
    sills()
    build_greenhouse()
    front_parts()
    lamp_shell()
    lamp_projectors()
    shield()
    mirror_shell()
    mirror_stem()
    rear_lamps()
    rear_lettering()
    valance()
    rear_corner()
    bumper_fittings()
    undertray()

def dress_to_datums():
    """Submillimetre die compensation at the extrema. The axle neighbourhood
    stays fixed. All matching edges receive exactly the same displacement."""
    def positions(ob):
        p=np.empty((len(ob.data.vertices),3),np.float32)
        ob.data.vertices.foreach_get('co',p.ravel())
        return p
    clouds=[positions(o) for o in ext.objects]
    mn=np.min([p.min(axis=0) for p in clouds],axis=0)
    mx=np.max([p.max(axis=0) for p in clouds],axis=0)
    wide=max(abs(p[:,1]).max() for o,p in zip(ext.objects,clouds) if not o.name.startswith('Mirror |'))
    log('Fitting shell in mm',mn*1000,mx*1000,wide*1000)
    for o,v in zip(ext.objects,clouds):
        p=v.astype(float)
        x,y,z=parts(p)
        x+=(-2.229-float(mn[0]))*smoother(-1.67,-2.15,x)+(2.306-float(mx[0]))*smoother(1.67,2.17,x)
        z+=(1.303-float(mx[2]))*smoother(1.084,1.281,z)
        a=abs(y)
        y+=np.sign(y)*((.95-float(wide))*smoother(.871,.938,a)*smoother(.996,.954,a)+(1.012-float(mx[1]))*smoother(.961,1.007,a))
        o.data.vertices.foreach_set('co',p.astype(np.float32).ravel())
        o.data.update()
    bpy.context.view_layer.update()
    scn['Datums']='Metres. +X forward, +Y left, +Z up. Ground Z zero. Origin midway between axles.'
    scn['Front wheel centres']='X 1.225, Y +/-0.7915, Z 0.343'
    scn['Rear wheel centres']='X -1.225, Y +/-0.8000, Z 0.361'
    scn['Shell']='4.535 x 1.900 x 1.303 m, 2.024 m including mirrors'

def build():
    reset()
    skin()
    dress_to_datums()
    log('Buck ready')
def save_master():
    scn.cycles.denoising_use_gpu=True
    scn.cycles.denoiser='OPENIMAGEDENOISE'
    scn.cycles.samples=96
    scn.cycles.use_denoising=True
    scn.cycles.max_bounces=9
    scn.cycles.transparent_max_bounces=16
    scn.render.resolution_x=1920
    scn.render.resolution_y=1080
    scn.render.resolution_percentage=100
    for screen in bpy.data.screens:
        if not screen.name.startswith('Layout'):continue
        for area in screen.areas:
            if area.type=='VIEW_3D':
                sp=area.spaces.active
                sp.clip_start=.005
                sp.clip_end=300.
                sp.region_3d.view_distance=6.
                sp.region_3d.view_location=(0.,0.,.65)
                sp.region_3d.view_rotation=(Vector((0.,0.,.65))-Vector((6.,5.,2.3))).to_track_quat('-Z','Y')
                sp.overlay.show_overlays=False
                sp.shading.type='SOLID'
                sp.shading.color_type='MATERIAL'
                sp.shading.light='STUDIO'
                sp.shading.studio_light='paint.sl'
                sp.shading.type='MATERIAL'
                sp.shading.studio_light='studio.exr'
                sp.shading.studiolight_rotate_z=.268
                sp.shading.studiolight_background_alpha=.42
                sp.shading.studiolight_background_blur=.91
    bpy.ops.file.pack_all()
    destination=WORK if 'stage' in ARGS else ROOT
    bpy.ops.wm.save_as_mainfile(filepath=str(destination/'exterior.blend'),compress=True)
    bpy.ops.export_scene.gltf(filepath=str(destination/'exterior.glb'),export_format='GLB',use_active_collection=False,export_apply=True,export_cameras=False,export_lights=False,export_materials='EXPORT',export_yup=True,export_normals=True)
def shoot(args):
    studio=bpy.data.collections.new('Proof | temporary')
    scn.collection.children.link(studio)
    def add(name,data,pos,aim=None):
        o=bpy.data.objects.new(name,data)
        studio.objects.link(o)
        o.location=Vector(pos)
        if aim is not None:o.rotation_euler=(Vector(aim)-Vector(pos)).to_track_quat('-Z','Y').to_euler()
        return o
    def area(name,pos,aim,w,h,power,col=(1.,1.,1.),gloss=True):
        data=bpy.data.lights.new(name,'AREA')
        data.energy=power
        data.color=col
        data.shape='RECTANGLE'
        data.size=w
        data.size_y=h
        ob=add(name,data,pos,aim)
        if not gloss:
            ob.visible_glossy=False
            ob.visible_transmission=False
            data.specular_factor=0.
        return ob
    center=(0,0,.55)
    scn.world=bpy.data.worlds.new('Paper')
    scn.world.use_nodes=True
    bg=scn.world.node_tree.nodes['Background']
    bg.inputs['Color'].default_value=(.54,.559,.61,1.)
    bg.inputs['Strength'].default_value=.24
    nt=scn.world.node_tree
    ray=nt.nodes.new('ShaderNodeLightPath')
    strength=nt.nodes.new('ShaderNodeMapRange')
    strength.inputs[3].default_value=.24
    strength.inputs[4].default_value=1.42
    nt.links.new(ray.outputs['Is Camera Ray'],strength.inputs[0])
    nt.links.new(strength.outputs[0],bg.inputs['Strength'])
    area('Wash',(1.1,1.1,6.),center,7.,4.,640,(1,.967,.952),False)
    area('Ceiling',(-.45,-.9,4.2),center,6.4,1.1,172,(.95,.969,1))
    area('Window',(4.4,.35,2.8),center,3.2,1.05,162,(1.,.973,.949))
    area('Strip | left',(.4,3.8,2.62),(0,.8,.72),6.4,.68,194,(.944,.963,1.))
    area('Strip | right',(-.45,-3.75,2.8),(0,-.76,.68),6.6,.77,212)
    area('Rear bank',(-4.2,.25,2.76),center,4.1,.88,178)
    area('Cool edge',(-2.,1.35,4.7),center,.63,5.5,100,(.86,.91,1))
    floor=bpy.data.meshes.new('Floor')
    floor.from_pydata([(-600,-600,0),(600,-600,0),(600,600,0),(-600,600,0)],[],[(0,1,2,3)])
    floor.materials.append(mat('Proof | neutral',(.29,.292,.308),0,.62))
    ground=floor.materials[0]
    gn=ground.node_tree.nodes
    wire=ground.node_tree.links.new
    gp=gn['Principled BSDF']
    ray=gn.new('ShaderNodeLightPath')
    wire(ray.outputs['Is Camera Ray'],gp.inputs['Emission Strength'])
    gp.inputs['Emission Color'].default_value=(.724,.751,.808,1.)
    floor_ob=add('Sweep',floor,(0,0,0))
    data=bpy.data.cameras.new('Inspection lens')
    cam=add('Camera',data,(0,0,0))
    scn.camera=cam
    scn.render.image_settings.file_format='PNG'
    scn.render.resolution_percentage=100
    scn.cycles.samples=64 if 'finish' in args else (10 if FAST else 20)
    scn.cycles.use_denoising=True
    scn.cycles.max_bounces=7
    scn.cycles.transparent_max_bounces=18
    scn.cycles.sample_clamp_indirect=8.
    scn.cycles.denoiser='OPENIMAGEDENOISE'
    scn.cycles.denoising_use_gpu=True
    scn.cycles.use_adaptive_sampling=True
    scn.cycles.adaptive_threshold=.0095 if 'finish' in args else .025
    scn.view_settings.view_transform='AgX'
    scn.view_settings.look='AgX - Medium High Contrast'
    scn.view_settings.exposure=-.64
    angles={
        'wing':((-3.15,-1.44,1.53),(-1.946,-.184,.893),52.,1570,920),
        'base':((.03,-.00001,-7.),(.03,0,.14),-4.96,1760,848),
        'low':((3.811,3.66,-.95),(.107,0,.32),43.,1540,870),
        'inside':((-.325,.327,1.063),(.898,.177,.984),20.,1536,910),
        'front':((11.65061,9.05577,1.69038),(.32785,0.,.65644),132.5626,1671,941),
        'rear':((-7.852,-5.322,1.517),(-.449,0,.558),87.9,1672,941),
        'high':((-5.255,-4.757,5.047),(-.095,0,.607),61.,1536,1024),
        'above':((4.9,-4.6,3.36),(.09,0,.62),54.,1660,1040),
        'side':((.03,7.,.67),(.03,0,.67),-4.86,1810,680),
        'right':((.03,-7.,.67),(.03,0,.67),-4.86,1810,680),
        'nose':((7.,0,.70),(0,0,.70),-2.32,1290,876),
        'tail':((-7.,0,.70),(0,0,.70),-2.32,1290,876),
        'top':((.03,-.00001,8.),(.03,0,0),-4.91,1810,915),
        'crest':((2.376,.09,.959),(2.045,0,.649),88.,1140,864),
        'light':((4.47934,2.28674,.65002),(1.94056,.617,.50097),83.6989,1536,1024),
        'grille':((4.3,.64,.75),(2.1,.15,.386),39.,1600,850),
        'script':((-7.28,0,1.438),(-2.15,0,.565),91.,1672,941),
        'sill':((1.174,2.458,.522),(-.068,.811,.356),43.,1560,768),
        'flank':((1.45,3.2,1.33),(-.11,.71,.734),53.,1650,920),
        'door':((-.36,2.41,1.06),(-.557,.846,.613),60.,1350,980),
        'mirror':((-.725,1.532,1.087),(.401,.899,.945),88.,1280,864)}
    for view in args:
        if view not in angles:continue
        loc,target,lens,w,h=angles[view]
        scn.render.resolution_x=w
        scn.render.resolution_y=h
        floor_ob.hide_render=loc[2]<0
        cam.location=loc
        cam.rotation_euler=(Vector(target)-Vector(loc)).to_track_quat('-Z','Y').to_euler()
        if view=='top':cam.rotation_euler=(0,0,pi)
        data.type='ORTHO' if lens<0 else 'PERSP'
        if lens<0:data.ortho_scale=-lens
        else:data.lens=lens
        scn.render.filepath=str(WORK/(view+'.png'))
        bpy.ops.render.render(write_still=True)
        log('Rendered',view)
def main():
    build()
    log(len(ext.objects),'meshes,',sum(len(o.data.vertices) for o in ext.objects),'points')
    if 'publish' in ARGS:save_master()
    if any(a not in ('publish','hi','buck','finish','test','stage','pbr') for a in ARGS):shoot(ARGS)
if __name__=='__main__' and bpy is not None:main()
