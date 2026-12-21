"""Toro Furia 6.0 | body and exterior fittings. Blender 4.2.
Pass -- OUTPUT for the vehicle build directory.
Design coordinates in mm are distance behind nose, distance to left, height.
"""
import os, sys, math, time, re
from pathlib import Path
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
ROOT = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
ROOT.mkdir(parents=True, exist_ok=True)
sys.path.append(os.environ['TORO_PY_LIB'])
import numpy as np
from numpy import sin, cos, pi, sqrt, maximum as maxv, minimum as minv, exp, abs as av
from scipy.interpolate import CubicSpline, BSpline, interp1d, PchipInterpolator, make_interp_spline, splprep, splev
from scipy.optimize import brentq
from shapely.geometry import Polygon, box, LineString, Point, MultiPolygon
import shapely, triangle
import bpy, bmesh
from mathutils import Vector, Matrix
from collections import Counter
import mathutils
T0=time.perf_counter()
def log(*args):print(f'[{time.perf_counter()-T0:5.1f}s]',*args,flush=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.unit_settings.system='METRIC'
scene.unit_settings.scale_length=1.0
scene.name='Toro Furia 6.0'
body=bpy.data.collections.new("Exterior")
scene.collection.children.link(body)
scene.render.engine='CYCLES'
scene.cycles.device='GPU'
prefs=bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type='OPTIX'
prefs.refresh_devices()
for d in prefs.devices:d.use=(d.type=='OPTIX')
log('Cycles',[(d.name,d.type) for d in prefs.devices if d.use])
scene.cycles.samples=96
scene.cycles.denoiser='OPTIX'
scene.cycles.use_denoising=True
scene.cycles.max_bounces=8
scene.cycles.transparent_max_bounces=12
scene.cycles.transmission_bounces=7
scene.render.resolution_x=2000
scene.render.resolution_y=1100
scene.render.resolution_percentage=100
scene.render.image_settings.file_format='PNG'
scene.render.image_settings.color_mode='RGB'
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.world=bpy.data.worlds.new('Pearl grey')
scene.world.color=(.42,.42,.42)
LITE='--quick' in sys.argv
DIRS={'x':np.array([1.,0.,0.]),'y':np.array([0.,1.,0.]),'z':np.array([0.,0.,1.])}
def arr(v):return np.asarray(v,dtype=float)
def v3(*xs):return np.stack(np.broadcast_arrays(*xs),axis=-1)
def dot(a,b):return np.sum(a*b,axis=-1)
def l2(a):return np.linalg.norm(a,axis=-1)
def unit(a):return a/maxv(1.e-12,l2(a))[...,None]
def interp(a,b,t):return a+(b-a)*t
def sat(x):return np.clip(x,0.,1.)
def smooth(a,b,t):
    t=sat((t-a)/(b-a));return t*t*(3.-2*t)
def soft(a,b,t):
    t=sat((t-a)/(b-a));return t*t*t*(10+t*(6*t-15))
def ease(t):return t*t*(3-2*t)
def cs(points,**kw):
    a=arr(points)
    return CubicSpline(a[:,0],a[:,1] if a.shape[1]==2 else a[:,1:],**kw)
def pch(points):
    a=arr(points)
    return PchipInterpolator(a[:,0],a[:,1] if a.shape[1]==2 else a[:,1:])
def line(a,b,n):return np.linspace(a,b,n)
def join(*parts):return np.concatenate(parts,axis=0)
def path(pts,n,closed=False,start=None,end=None):
    pts=arr(pts)
    if closed:pts=join(pts,pts[:1])
    d=np.r_[0,np.cumsum(l2(np.diff(pts,axis=0)))]
    return CubicSpline(d,pts,bc_type='periodic' if closed else ('natural' if start is None else ((1,arr(start)),(1,arr(end)))))(np.linspace(0,d[-1],n,endpoint=not closed))
def bez(p,t):
    p=arr(p)
    while len(p)>1:p=interp(p[:-1],p[1:],t[...,None])
    return p[0]
def bz(points,n):
    a,b,c,d=arr(points)
    t=line(0.,1.,n)[:,None]
    return (1-t)**3*a+3*t*(1-t)**2*b+3*t*t*(1-t)*c+t**3*d
def chain(*p):return join(*[x[:-1] for x in p[:-1]],p[-1])
def corner(points,r=6):
    b=Polygon(points)
    if r>0:b=b.buffer(-r,join_style=2).buffer(r,quad_segs=7)
    return b
def polycoords(pg):return np.array(pg.exterior.coords[:-1])
def boxr(x0,y0,x1,y1,r=0):
    return box(x0+r,y0+r,x1-r,y1-r).buffer(r,quad_segs=8) if r else box(x0,y0,x1,y1)
def ellipse(xx,yy,a,b,n=64):
    t=np.arange(n)*2*pi/n
    return Polygon(v3(xx+a*cos(t),yy+b*sin(t)))
def glob(v):return (arr(v)*(-1,1,1)+(2235,0,0))*.001
def mat(n,col,metal=0.,rough=.36,coat=0.,cr=.08,alpha=1.,ior=1.48,spec=.5,trans=0.,emit=None):
    m=bpy.data.materials.new(n);m.use_nodes=True
    p=m.node_tree.nodes.get("Principled BSDF")
    for key,v in [('Base Color',(*col,1.)),('Metallic',metal),('Roughness',rough),('Coat Weight',coat),('Coat Roughness',cr),('Alpha',alpha),('IOR',ior),('Specular IOR Level',spec),('Transmission Weight',trans)]:p.inputs[key].default_value=v
    if emit:
        p.inputs['Emission Color'].default_value=(*emit[0],1)
        p.inputs['Emission Strength'].default_value=emit[1]
    if alpha<1:m.surface_render_method='BLENDED'
    m.diffuse_color=(*col,alpha);m.roughness=rough;m.metallic=metal
    return m
def bs(m):return m.node_tree.nodes.get('Principled BSDF')
def nod(m,n,xx,yy):
    q=m.node_tree.nodes.new(n);q.location=(xx,yy);return q
def link(m,node,sock,dest,key):m.node_tree.links.new(node.outputs[sock],dest.inputs[key])
def texmap(m,img):
    tex=nod(m,'ShaderNodeTexImage',-420,350);tex.image=img
    link(m,tex,'Color',bs(m),'Base Color')
    return tex
paint=mat('Arancio | tangerine pearl',(.98,.116,.00155),.536,.215,.393,.061,spec=.317)
inside=mat('Arancio | returns',(.385,.044,.0035),.45,.32,.21)
shadow=mat('Coachwork | deep reveal',(.006,.0046,.0043),.12,.48,spec=.24)
satin=mat('Anthracite | moulding',(.016,.017,.020),.34,.265,.15)
black=mat('Nero | satin black',(.006,.0065,.0085),.22,.34,spec=.35)
piano=mat('Nero | polished enamel',(.007,.0075,.009),.25,.19,.36,.09)
seal=mat('EPDM | seal',(.009,.0095,.011),.04,.448,spec=.31)
void=mat('Duct | interior',(.0022,.0023,.0028),.05,.76,spec=.14)
liner=mat('Arch | charcoal felt',(.014,.015,.016),.08,.65,spec=.25)
grill=mat('Grille | woven alloy',(.092,.102,.115),.73,.284,.17,.195)
alloy=mat('Alloy | satin',(.355,.37,.4),.79,.29)
chrome=mat('Chrome | reflector',(.75,.78,.81),.94,.115,.25)
bright=mat('Chrome | brightwork',(.8,.835,.89),.73,.185,.33,.10)
graphite=mat('Graphite | reflective',(.08,.085,.093),.9,.198,.32,.14)
gold=mat('Crest | gold',(.95,.57,.147),.86,.22,.25)
ceramic=mat('Blackout | ceramic',(.006,.0075,.0085),.1,.145,.24,.08)
mirror=mat('Mirror | silvered',(.75,.772,.792),1,.043,.1)
exhaust=mat('Inox | buffed',(.445,.427,.404),.92,.18,.12)
exinner=mat('Inox | heated',(.093,.071,.051),.82,.365)
def glazing(name,tint,transparency,roughness,reflect=1):
    # A tinted alpha surface for real time and a Fresnel coating for Cycles.
    # Both outputs remain editable and travel in the packed master.
    lens=name.startswith('Optics')
    col=(.47,.516,.542) if lens else (.011,.019,.023)
    m=mat(name,col,.16 if lens else .33,max(.069,roughness),.17,.055,alpha=1.-transparency)
    p=bs(m);p.label='Viewport and glTF'
    p.location=(-110,740)
    out=m.node_tree.nodes.get('Material Output');out.location=(288,710)
    out.target='EEVEE';out.is_active_output=True
    out.label='Preview and export'
    fres=nod(m,'ShaderNodeFresnel',-365,-440);fres.inputs[0].default_value=1.458
    mix=nod(m,'ShaderNodeMixShader',178,-391)
    tr=nod(m,'ShaderNodeBsdfTransparent',-132,-536)
    tr.inputs[0].default_value=(*(np.array(tint)*transparency),1.)
    glossy=nod(m,'ShaderNodeBsdfAnisotropic',-132,-691)
    glossy.inputs['Color'].default_value=(.984,.992,1.,1.)
    glossy.inputs['Roughness'].default_value=roughness
    link(m,fres,'Fac',mix,0);link(m,tr,0,mix,1);link(m,glossy,0,mix,2)
    final=nod(m,'ShaderNodeOutputMaterial',431,-396)
    final.target='CYCLES';final.is_active_output=True;final.label='Coated glass'
    link(m,mix,0,final,'Surface')
    out.is_active_output=True
    assert m.node_tree.get_output_node('CYCLES')==final and m.node_tree.get_output_node('EEVEE')==out
    m['coverage']=1-transparency;m['glass_color']=tint
    return m
wind=glazing('Glass | solar windscreen',(.86,.92,.925),.72,.025)
sideglass=glazing('Glass | graphite side',(.85,.893,.92),.535,.031)
backglass=glazing('Glass | backlight',(.87,.895,.91),.46,.03)
cover=glazing('Optics | clear lens',(.959,.983,.993),.96,.044)
crystal=glazing('Optics | borosilicate',(.96,.97,1.),.856,.06)
def makecarbon():
    # Twill: two by two, with curved tows and finer spun filaments in each strand.
    n=512
    v,u=np.indices((n,n))/n*8
    shift=(np.floor(u)-np.floor(v))%4
    up=shift<2
    a=np.where(up,u%1,v%1)
    b=np.where(up,(v%1+1-shift)%2,(u%1+shift-2)%2)
    tex=(.54+.46*sin(pi*a)**.32)*(.38+.62*sin(pi*b/2)**.75)
    tex=tex*np.where(up,.38,1.)*(.84+.12*cos(2*pi*8*a)+.04*sin(2*pi*12*a))
    rgb=(.0019+tex*.062)[:,:,None]*np.array([.955,.98,1.035])
    img=bpy.data.images.new('Twill 2x2 · graphite',width=n,height=n,alpha=False)
    img.pixels.foreach_set(np.ascontiguousarray(np.dstack([np.clip(1.055*rgb**(1/2.4)-.055,0,1),np.ones((n,n))]),np.float32).ravel());img.update();img.pack()
    m=mat('Carbon | lacquered twill',(.026,.03,.031),.51,.313,.379,.119)
    tex=texmap(m,img)
    # Image-space derivatives of the wrap, periodic across both tile boundaries.
    from scipy.ndimage import gaussian_filter
    height=gaussian_filter(rgb[:,:,0]/0.062,2.7,mode='wrap')
    dv,du=[(np.roll(height,1,k)-np.roll(height,-1,k))*.46 for k in [0,1]]
    normal=np.stack((du,dv,np.ones_like(du)),axis=2)
    normal=normal/np.linalg.norm(normal,axis=2)[:,:,None]*.5+.5
    nim=bpy.data.images.new('Twill 2x2 · normal',width=n,height=n,alpha=False)
    nim.colorspace_settings.name='Non-Color'
    rgba=np.dstack([normal,np.ones((n,n))]).astype(np.float32)
    nim.pixels.foreach_set(rgba.ravel());nim.update();nim.pack()
    bump=nod(m,'ShaderNodeNormalMap',-242,-250)
    bump.inputs['Strength'].default_value=.8
    ntex=nod(m,'ShaderNodeTexImage',-652,-217);ntex.image=nim
    link(m,ntex,'Color',bump,'Color');link(m,bump,0,bs(m),'Normal')
    return m
carbon=makecarbon()
def weave(xy,d=19.4,rot=0.):
    u,v=xy.T
    return v3(u*cos(rot)-v*sin(rot),v*cos(rot)+u*sin(rot))/d
def cross(a,b):return np.cross(a,b)
def normfn(fn,u,v,sgn=1):
    h=.045
    return unit(cross(fn(u+h,v)-fn(u-h,v),fn(u,v+h)-fn(u,v-h)))*sgn
def offset(fn,z,sgn=1):return lambda u,v:fn(u,v)+normfn(fn,u,v,sgn)*z
def orientation(sgn,fn,uv):
    if type(sgn) in (int,float):return sgn
    n=normfn(fn,*uv.T)
    d=DIRS[sgn] if isinstance(sgn,str) else arr(sgn)
    return 1 if np.median(dot(n,d))>=0 else -1
def make(name,v,f,m,n=None,uv=None,mirror=True,smooth=True,bevel=0,side=1):
    # Face order specified for the longitudinal design coordinate system.
    v=arr(v).reshape(-1,3);f=np.asarray(f,dtype=np.int32)
    if len(f)==0:return []
    if not np.isfinite(v).all():raise ValueError(name+' invalid coordinates')
    if n is not None:n=np.asarray(n).reshape(-1,3)
    if uv is not None:uv=arr(uv).reshape(-1,2)
    obs=[]
    for side in ([1,-1] if mirror else [side]):
        label=name+(' · L' if side==1 else ' · R') if mirror else name
        me=bpy.data.meshes.new(label)
        pts=glob(v)*[1.,side,1.]
        # Design space is left-handed relative to the Blender world.
        faces=np.ascontiguousarray(f[:,::-1] if side==1 else f,dtype=np.int32)
        me.vertices.add(len(v));me.vertices.foreach_set('co',np.ascontiguousarray(pts,np.float32).ravel())
        me.loops.add(faces.size);me.loops.foreach_set('vertex_index',faces.ravel())
        me.polygons.add(len(f));me.polygons.foreach_set('loop_start',np.arange(0,faces.size,faces.shape[1],dtype=np.int32))
        if smooth:me.polygons.foreach_set('use_smooth',np.ones(len(f),np.bool_))
        me.materials.append(m)
        if uv is not None:
            me.uv_layers.new(name='UVMap').data.foreach_set('uv',np.ascontiguousarray(uv[faces],np.float32).ravel())
        me.update(calc_edges=True)
        if n is not None:me.normals_split_custom_set_from_vertices((n*[-1.,side,1.]).tolist())
        ob=bpy.data.objects.new(label,me);body.objects.link(ob)
        if bevel:
            mod=ob.modifiers.new('Edge radius','BEVEL');mod.width=bevel*.001;mod.segments=4;mod.limit_method='ANGLE';mod.angle_limit=.37;mod.harden_normals=True
            wn=ob.modifiers.new('Weighted highlights','WEIGHTED_NORMAL');wn.keep_sharp=True;wn.weight=35
        obs.append(ob)
    return obs
def gridfaces(h,w,xcyc=False,ycyc=False):
    j,i=np.indices((h-1+int(ycyc),w-1+int(xcyc)))
    a=j*w+i;b=j*w+(i+1)%w;c=((j+1)%h)*w+(i+1)%w;d=((j+1)%h)*w+i
    return np.stack((a,b,c,d),-1).reshape(-1,4)
def grid(name,v,m,sgn=1,n=None,uv=None,xcyc=False,ycyc=False,**kw):
    v=arr(v);h,w,_=v.shape;f=gridfaces(h,w,xcyc,ycyc)
    if type(sgn) not in (int,float):
        ds=DIRS[sgn] if type(sgn)==str else arr(sgn)
        q=v.reshape(-1,3)[f]
        sgn=1 if np.median(dot(cross(q[:,1]-q[:,0],q[:,3]-q[:,0]),ds))>=0 else -1
    if sgn<0:f=f[:,::-1]
    return make(name,v,f,m,n,uv,**kw)
def square(name,fn,xx,yy,m,sgn=1,delta=0.,uvfn=None,normal=True,**kw):
    u,v=np.meshgrid(xx,yy)
    sg=orientation(sgn,fn,v3(u.ravel(),v.ravel()))
    n=normfn(fn,u,v,sg) if normal or delta else None
    vert=fn(u,v)+(n*delta if delta else 0.)
    tex=uvfn(u,v) if uvfn else None
    return grid(name,vert,m,sg,n=n if normal else None,uv=tex,**kw)
def triangulate(poly,step=12,inner=0):
    if not poly.is_valid:poly=shapely.make_valid(poly)
    if poly.geom_type!='Polygon':raise ValueError(poly.geom_type)
    polys=[poly.exterior]+list(poly.interiors);pts=[];lines=[];k=0
    for ring in polys:
        xy=np.array(shapely.segmentize(ring,step*.88).coords[:-1])[:,:2]
        ix=np.arange(len(xy))+k;k+=len(xy)
        pts.append(xy);lines.append(np.c_[ix,np.roll(ix,-1)])
    inp={'vertices':np.vstack(pts),'segments':np.vstack(lines)}
    if len(polys)>1:inp['holes']=arr([Polygon(i).representative_point().coords[0] for i in polys[1:]])
    out=triangle.triangulate(inp,'pzQq25a%.5f'%(step*step*.51))
    return out['vertices'],out['triangles'],out['segments']
def domains(region):
    if region.is_empty:return []
    if region.geom_type=='Polygon':return [region]
    return [q for c in region.geoms if c.geom_type in ('Polygon','MultiPolygon','GeometryCollection') for q in domains(c) if q.area>.002]
def panel(name,pg,fn,m=paint,sgn=1,step=12,bevel=0.,depth=0.,gap=0.,delta=0.,uvfn=None,ret=None,exclude=None,**kw):
    # Face normals follow the generating surface. At the perimeter turn through a
    # tangent quarter circle into the pressed return with a separate dark hem.
    if gap or bevel:pg=pg.buffer(-gap-bevel,join_style=2)
    res=[]
    for poly in domains(pg):
        poly=poly.simplify(.019,preserve_topology=True)
        if poly.area<.01:continue
        uv,f,edges=triangulate(poly,step*(1.6 if LITE else 1.))
        u,v=uv.T
        sign=orientation(sgn,fn,uv)
        nn=normfn(fn,u,v,sign)
        pts=fn(u,v)+nn*delta
        tex=uvfn(u,v) if uvfn else (weave(uv) if m==carbon else None)
        if sign<0:f=f[:,::-1]
        if not (bevel or depth):
            res+=make(name,pts,f,m,nn,tex,**kw);continue
        # Orient boundary edges so face interior is to the left.
        ee=np.concatenate([f[:,[0,1]],f[:,[1,2]],f[:,[2,0]]])
        keys=np.sort(ee,axis=1);key=keys[:,0].astype('int64')*len(pts)+keys[:,1]
        _,ix,cnt=np.unique(key,return_counts=True,return_index=True)
        edges=ee[ix[cnt==1]]
        if exclude is not None:edges=edges[~exclude(uv[edges].mean(1))]
        bd,inv=np.unique(edges,return_inverse=True);inv=inv.reshape(-1,2)
        t=unit(pts[edges[:,1]]-pts[edges[:,0]])
        rn=unit(cross(t,nn[edges].mean(axis=1)))
        perp=np.zeros((len(bd),3))
        for i in range(2):np.add.at(perp,inv[:,i],rn)
        perp=unit(perp)
        norms=nn[bd]
        rings=[pts];ns=[nn];ts=[tex] if tex is not None else None
        profile=[]
        if bevel:
            for angle in [pi/8,pi/4,3*pi/8,pi/2]:
                profile.append([bevel*sin(angle),bevel*(1-cos(angle)),angle])
        if depth>bevel:profile.append([bevel,depth,pi/2])
        ff=[f];prev=bd
        for i,(w,h,a) in enumerate(profile):
            current=len(pts)+i*len(bd)+np.arange(len(bd))
            rings.append(pts[bd]+perp*w-norms*h)
            ns.append(norms*cos(a)+perp*sin(a))
            if ts is not None:ts.append(tex[bd]+[0,(w+h)/19])
            a,b=prev[inv[:,0]],prev[inv[:,1]];c,d=current[inv[:,0]],current[inv[:,1]]
            ff.extend([np.c_[b,a,c],np.c_[b,c,d]])
            prev=current
        res+=make(name,np.vstack(rings),np.vstack(ff),m,np.vstack(ns),np.vstack(ts) if ts else None,**kw)
        if ret and len(profile):
            for ob in res[-(2 if kw.get('mirror',True) else 1):]:
                ob.data.materials.append(ret)
                ar=np.zeros(len(ob.data.polygons),dtype=np.int32);ar[-len(inv)*2:]=1
                ob.data.polygons.foreach_set('material_index',ar)
    return res
def sweep(pts,r=1.,seg=10,closed=False,up=None):
    pts=arr(pts);t=np.roll(pts,-1,axis=0)-np.roll(pts,1,axis=0)
    if not closed:t[0]=pts[1]-pts[0];t[-1]=pts[-1]-pts[-2]
    t=unit(t)
    if up is None:up=DIRS[['x','y','z'][np.argmin(np.max(np.abs(t),0))]]
    a=unit(cross(t,up));b=cross(t,a)
    ang=np.arange(seg)*2*pi/seg
    if type(r) is tuple:r,s=r
    else:s=r
    r=np.broadcast_to(r,(len(t),));s=np.broadcast_to(s,(len(t),))
    return pts[:,None,:]+a[:,None,:]*cos(ang)[None,:,None]*r[:,None,None]+b[:,None,:]*sin(ang)[None,:,None]*s[:,None,None]
def tube(name,pts,r,m,seg=10,closed=False,up=None,**kw):
    return grid(name,sweep(pts,r,seg,closed,up),m,xcyc=True,ycyc=closed,**kw)
def ribbon(name,lineuv,fn,r,m,sgn=1,delta=0.,close=False,**kw):
    co=arr(lineuv)
    if close:
        # Fillets and offsets sometimes leave coincident stations on adjacent arcs.
        safe=l2(np.roll(co,-1,axis=0)-co)>.056
        if safe.sum()>=4:co=co[safe]
    u,v=co.T
    n=normfn(fn,u,v,sgn)
    return tube(name,fn(u,v)+delta*n,r,m,closed=close,up=n,**kw)
def patchline(pg,step=7):return polycoords(shapely.segmentize(pg,step))
def frame(name,pg,fn,r,m,sgn=1,delta=0.,step=6,**kw):
    return ribbon(name,patchline(pg,step),fn,r,m,sgn,delta,True,**kw)
def wall(name,pg,fn,shift,m,step=7,delta=0.,sgn=1,**kw):
    u,v=patchline(pg,step).T
    a=fn(u,v)+normfn(fn,u,v,sgn)*delta
    b=a+shift if not callable(shift) else shift(u,v)
    return grid(name,[a,b],m,1,xcyc=True,**kw)
def tor(name,c,a,b,r,w,m,n=72,**kw):
    t=np.arange(n)*2*pi/n
    return tube(name,arr(c)+arr(a)*r*cos(t)[:,None]+arr(b)*r*sin(t)[:,None],w,m,closed=True,up=cross(a,b),**kw)
def lathe(name,c,a,b,rings,m,n=72,closed=False,**kw):
    t=np.arange(n)*2*pi/n;z=unit(cross(a,b));r,h=arr(rings).T
    v=arr(c)+r[:,None,None]*(arr(a)*cos(t)[:,None]+arr(b)*sin(t)[:,None])+h[:,None,None]*z
    return grid(name,v,m,xcyc=True,ycyc=closed,**kw)
def cap(name,c,a,b,r,m,n=64,**kw):
    t=np.arange(n)*2*pi/n
    v=np.vstack((c,arr(c)+arr(a)*r*cos(t)[:,None]+arr(b)*r*sin(t)[:,None]))
    return make(name,v,np.c_[np.zeros(n,int),np.arange(n)+1,(np.arange(n)+1)%n+1],m,smooth=False,**kw)
def peg(name,c,a,b,r,h,m,n=48,**kw):
    # Cylindrical fitting with capped ends and smooth wall.
    t=np.arange(n)*2*pi/n
    e=arr(a)*cos(t)[:,None]+arr(b)*sin(t)[:,None]
    z=unit(cross(a,b));v=np.vstack((arr(c)+e*r-z*h/2,arr(c)+e*r+z*h/2,arr(c)-z*h/2,arr(c)+z*h/2))
    f=gridfaces(2,n,True);k=np.arange(n)
    return make(name,v,np.vstack((f[:,[0,1,2]],f[:,[0,2,3]],np.c_[k,2*n+0*k,(k+1)%n],np.c_[k+n,(k+1)%n+n,2*n+1+0*k])),m,**kw)
def wingbox(name,c,w,a,b,m,bev=1.,**kw):
    i,j,k=arr(a),arr(b),unit(cross(a,b));x,y,z=arr(w)*.5
    v=arr(c)+np.array([xx*i*x+yy*j*y+zz*k*z for zz in (-1,1) for yy in (-1,1) for xx in (-1,1)])
    f=[[0,2,3,1],[4,5,7,6],[0,1,5,4],[2,6,7,3],[0,4,6,2],[1,3,7,5]]
    return make(name,v,f,m,bevel=bev,**kw)


def screen(name,pg,fn,spacing,r,m=grill,delta=0,stagger=.9,diag=1.,sgn=1,step=14,**kw):
    # Diamond grille, each length clipped to the recess profile.
    if LITE:return
    x0,y0,x1,y1=pg.bounds
    y0-=60;y1+=60
    vv=[];ff=[];k=0
    for it,a in enumerate([diag,-diag]):
        for u in np.arange(x0-(y1-y0)*av(a),x1+(y1-y0)*av(a),spacing):
            ls=LineString([(u,y0),(u+(y1-y0)*a,y1)]).intersection(pg)
            for seg in shapely.get_parts(ls):
                if seg.is_empty or seg.length<.2:continue
                d=arr(seg.coords);p=line(d[0],d[-1],max(2,int(seg.length/step+1)))
                vv.append((p,delta+it*stagger))
    if not vv:return
    p=np.vstack([q for q,_ in vv]);d=np.concatenate([np.full(len(q),dr) for q,dr in vv])
    v=fn(*p.T);n=normfn(fn,*p.T,sgn)
    v+=n*d[:,None]
    ring=5
    out=[]
    for q,dr in vv:
        i=len(q)
        out.append(sweep(v[k:k+i],r,ring,up=n[k:k+i]).reshape(-1,3))
        ff.append(gridfaces(i,ring,True)+k*ring)
        k+=i
    return make(name,np.vstack(out),np.vstack(ff),m,**kw)


"""Compound section lines for the two clamshells and door skins."""
AX=[(1070.,311.,356.,350.,805.,235.),(3720.,329.,372.,362.,835.,335.)]
# Crown, luggage opening, fender highlight, shoulder roll, plan width.
section=cs([
#   s    0   370  550  707  792  842  width
 (  20, 406, 402, 398, 394, 385, 373, 911),
 ( 110, 457, 453, 450, 445, 436, 425, 920),
 ( 300, 550, 547, 544, 538, 529, 517, 943),
 ( 525, 635, 629, 625, 617, 608, 597, 962),
 ( 780, 707, 697, 691, 686, 680, 668, 973),
 ( 990, 750, 740, 735, 733, 728, 716, 977),
 (1140, 774, 763, 755, 749, 742, 731, 976),
 (1260, 791, 775, 763, 746, 734, 722, 973),
 (1440, 800, 777, 749, 712, 697, 687, 966),
 (1700, 799, 765, 737, 713, 702, 692, 959),
 (2090, 806, 786, 765, 753, 746, 738, 958),
 (2540, 846, 827, 809, 794, 786, 778, 970),
 (3030, 879, 864, 845, 825, 815, 806, 993),
 (3480, 887, 879, 870, 848, 836, 827,1015),
 (3780, 865, 868, 866, 854, 844, 837,1020),
 (4040, 832, 843, 854, 850, 845, 836,1014),
 (4250, 811, 815, 841, 836, 829, 820,1001),
 (4400, 795, 799, 819, 812, 805, 794, 981),
 (4480, 782, 787, 807, 797, 786, 774, 969),
],bc_type='natural')
keys=arr([0,370,550,707,792,842,892,929,958,990,1030,1080,1160,1280,1390,1490,1610,1740,1900])
def shell_data():
    ys=[];zs=[]
    for s in line(0,4500,451):
        c,l,g,k,e,h,w=section(s)
        # The fender crowns have a slightly quicker top radius at the very back.
        rear=soft(2400,4000,s)
        y0=w-119-rear*7
        shoulder=(1+rear*.14)
        y=[0,370*(1+(y0/842-1)*.28),550*(1+(y0/842-1)*.52),707*(1+(y0/842-1)*.79),y0-49.5,y0,w-70-rear*5,w-36-rear*3,w-16.5-rear*1.6,w-6.8,w-2.0,w-.35,w,w-2.5,w-8,w-17,w-36,w-60,w-98]
        z=[c,l,g,k,e,h,h-6.8,h-17.7,h-37.2,h-65.4,h-104.7,h-154.5,h-234.5,h-354.5,h-464.5,h-564.5,h-684.5,h-814.5,h-974.5]
        ys.append(CubicSpline(keys,y,bc_type=((1,1+(y0/842-1)*.14),'natural')).c)
        zs.append(CubicSpline(keys,z,bc_type=((1,0),'natural')).c)
    return np.stack([ys,zs],axis=1)
# Tensor cubic evaluation with per-knot coefficients.
shell_table=shell_data()
def evalcols(u,v,idx=0):
    i=np.clip(np.floor(u*.1).astype(int),1,len(shell_table)-3)
    a=u*.1-i
    j=np.clip(np.searchsorted(keys,v)-1,0,len(keys)-2)
    h=v-keys[j]
    def lookup(i):
        q=shell_table[i,idx,:,j]
        return ((q[...,0]*h+q[...,1])*h+q[...,2])*h+q[...,3]
    p0,p1,p2,p3=lookup(i-1),lookup(i),lookup(i+1),lookup(i+2)
    return p1+.5*a*((p2-p0)+a*((2*p0-5*p1+4*p2-p3)+a*(-p0+3*p1-3*p2+p3)))
def height(u,v):return evalcols(u,av(v),1)
def height_v(u,z):
    v=section(u)[...,5]+925.5-z
    for i in range(6):v-=np.clip((height(u,v)-z)/minv(-.075,(height(u,v+.1)-height(u,v-.1))*5),-125,125)
    return v
def sideUV(s,z):return v3(s,height_v(s,z))
def width(u,v):return evalcols(u,av(v),0)
def arch(r,h,a,b,t):return ((av(r)/a)**t+(maxv(0,h)/b)**t)**(1/t)
def archdist(s,h,ax):
    x,z,rx,rz,_,_=ax
    return (arch(s-x,h-z,rx,rz,2.10)-1)*rx
def bodyfn(s,v):
    s,v=np.broadcast_arrays(s,v)
    w=av(v);y=width(s,w);h=height(s,w)
    # The body side takes a set under the shoulder, then draws in at the sill.
    belt=soft(1185,1605,s)*soft(3530,3175,s)
    p=sat((s-1400)/1940)
    tuck=325+182*p-50*p*p
    y-=belt*(12*soft(679,402,h)+11*soft(538,350,h)+16*soft(385,289,h))
    y-=belt*(15.5*exp(-((h-tuck)/93)**2))
    # Low highlight scallop returning to the rear wing.
    y+=soft(1330,1620,s)*soft(3230,2700,s)*(8.7*exp(-((h-tuck+32)/64)**2)-9.5*exp(-((h-tuck-96)/99)**2))
    y+=belt*(4.6*soft(tuck+8,tuck+54,h)-5.1*soft(tuck+86,tuck+195,h))
    # The quarter panels stand proud over a rolled 9 mm wheel-lip.
    for ax in AX:
        a=archdist(s,h,ax)
        mask=soft(858,952,w)
        y+=mask*(3.6*exp(-((a-4)/8.3)**2)+2.9*exp(-((a-22)/43)**2))
    # Rear side tapers into the lower bumper. Body lines are faired into the skirt.
    y-=soft(4030,4390,s)*(9*soft(525,270,h)+30*soft(338,175,h))
    return v3(s,np.sign(v)*y,h)
def body_y(s,v):return bodyfn(s,v)[...,1]
def atside(s,h):return bodyfn(s,height_v(s,h))
def atanide(s,y,h):return None
def findv(s,y):
    s,y=np.broadcast_arrays(s,y)
    v=y*842/(section(s)[...,6]-119)
    for i in range(5):
        v-=np.clip((width(s,v)-y)/maxv(.15,(width(s,v+.03)-width(s,v-.03))/.06),-25,25)
    return v
def arches(ax,bottom=124):
    x,z,rx,rz,_,_=ax
    theta=line(pi,0,121)
    top=v3(x+rx*np.sign(cos(theta))*av(cos(theta))**(2/2.1),z+rz*av(sin(theta))**(2/2.1))
    return join([[x-rx,bottom]],top,[[x+rx,bottom]])
def archuv(ax):
    pts=arches(ax)
    return sideUV(*pts.T)
def lip(ax,tag):
    x,z,rx,rz,y,w=ax
    pts=arches(ax,164)
    if tag=='Rear':pts[-1,1]=197.
    top=atside(*pts.T)
    # Normal to the wheel opening in the elevation plane.
    n=unit(np.gradient(pts,axis=0)[:,::-1]*arr([-1,1]))
    def liprow(k,d):
        t=pts+n*k
        a=atside(*t.T);a[:,1]-=d
        return a
    grid(tag+' wing | rolled hem',[liprow(2,.25),liprow(.8,.34),liprow(-.65,1.05),liprow(-1.18,2.33),liprow(-1.2,5.8),liprow(-.65,11),liprow(.45,15)],paint,'y')
    q=liprow(.45,15)
    end=top.copy();end[:,1]=y-w*.5-32
    rows=[q]
    for t in [.085,.175,.24,.6,.87,1.]:
        p=interp(q,end,t)
        p[:,[0,2]]+=n*2.7*ease(t)
        rows.append(p)
    grid(tag+' arch | wheelhouse',rows,liner,-1)
    # Side wall at the inboard edge of the aperture, left clear at the hub.
    plane=lambda s,h:v3(s,y-w*.5-32,h)
    lip2=rows[-1][:,[0,2]]
    pg=Polygon(join(lip2,[[lip2[-1,0],154.2],[lip2[0,0],154.2]]))
    uu=line(x-rx,x+rx,22)
    grid(tag+' arch | closing finisher',[v3(uu,y-w*.5-32,153.5),v3(uu,y-w*.5-57,155.7)],liner,-1)
    panel(tag+' arch | splash shield',pg,plane,liner,-1,step=38)
    tube(tag+' arch | edge seal',rows[0],1.83,black,up=(0,1,0))
def nose_seam(s,v):
    return 457-4.0*(v/875)**2+42*smooth(204,716,s)
def start_s(v):
    s=110+24*(v/830)**2+37*(v/830)**6
    for i in range(8):
        u=height(s,v)-nose_seam(s,v)
        d=(height(s+.15,v)-height(s-.15,v)-nose_seam(s+.15,v)+nose_seam(s-.15,v))/.30
        s-=u/maxv(.08,d)
    return s
SF=AX[0][0]-AX[0][2]
def seam_z(s):
    v=height_v(s,s*0.+485)
    for i in range(4):v=height_v(s,nose_seam(s,v))
    return height(s,v)
def arcf_z():
    return brentq(lambda s:float(archdist(s,seam_z(s),AX[0])),SF,1070.)
SFARC=arcf_z()
VFARC=height_v(SFARC,seam_z(SFARC))
def nose_uv():
    t=line(0,VFARC,185)
    return v3(start_s(t),t)
def rear_join(v):
    a=av(v)
    return 4373-22*(a/840)**2-24*(a/960)**4-136*soft(906,1410,a)
def rear_corner_h(s):return 477+13*smooth(4060,4390,s)
def aft_end(v):return height(rear_join(v),v)-rear_corner_h(rear_join(v))
VREAR=brentq(aft_end,1090,1410)
def rear_uv():
    t=join(line(0,820,67)[:-1],line(820,VREAR,101))
    return v3(rear_join(t),t)
SREAR=float(rear_join(VREAR))
def shoulder_seam():
    s=brentq(lambda s:archdist(s,rear_corner_h(s),AX[1]),3720,4092)
    return s
SRARC=shoulder_seam()
def cowl_lower(t):
    # Lower windshield edge bows forward over the luggage panel.
    t=av(t)
    return v3(1108+70*t**2+110*t**5,818*t)
def cowl(t):
    s,y=cowl_lower(t).T
    return bodyfn(s,findv(s,y))
def glass_sill_uv():
    # Sill, small front vent triangle and the buttress cutaway.
    pts=join(bz([(1288,818),(1379,850),(1449,870),(1532,870)],32)[:-1],
             bz([(1532,870),(2000,870),(2290,876),(2648,869)],60)[:-1],
             bz([(2648,869),(3020,861),(3550,820),(3820,770)],70))
    return v3(pts[:,0],findv(*pts.T))
sillproj=cs(glass_sill_uv())
def sillv(u):return sillproj(u)
def sill(u):return bodyfn(u,sillv(u))
def hood_edge(u):return 376+104*(1-(maxv(1150-u,0)/1030)**1.66)
def hood_end(t):return cowl_lower(t)[...,0]-0.
def clip_arch(ax):
    uv=archuv(ax)
    return Polygon(join(uv,[[uv[-1,0],1950],[uv[0,0],1950]]))
def centerfill(pts):return Polygon(join(pts,pts[-2:0:-1]*[1,-1]))
def sidecont(points,n):return sideUV(*path(points,n).T)
def hem(name,uv,r=2.65,off=-2.9,fn=bodyfn,**kw):
    return ribbon(name,uv,fn,r,shadow,1,off,**kw)
def shape_report():
    log('Axle positions and seam ends',SFARC,VFARC,SRARC,VREAR,SREAR)
    for u in [110,175,260,350,450,615,725,890,1070,1288,1375,1480,1550,1880,2350,2650,3150,3410,3720,4030,4280,4370]:
        log('Station',u,'top contour',np.round(bodyfn(u,arr([0,377,735,842,900,970,1040,1140,1210]))[:,1:]).astype(int).T.tolist())
    log('front seam',np.round(bodyfn(*nose_uv()[::13].T),2).tolist())
    log('rear seam',np.round(bodyfn(*rear_uv()[::12].T),2).tolist())
    log('sill',np.round(sill(line(1288,3820,17)),2).tolist())
    log('mid arch',atside(*arches(AX[0])[61]))





# Published dimensions anchor wheelbase and openings. The curved bonnet and
# scissor-door shuts are laid out on the developed half section.
from shapely.affinity import scale as scalepoly
def full(pg):return pg.union(scalepoly(pg,xfact=1,yfact=-1,origin=(0,0)))
def pairx(pg):return pg.union(scalepoly(pg,xfact=-1,yfact=1,origin=(0,0)))
def cowl_uv(t):
    s,y=cowl_lower(t).T
    return v3(s,findv(s,y))
def lampshape():
    s=line(72.,465.,63)
    insidev=hood_edge(s)
    # Lines of the swept headlamp carriers. The divisions follow the hood gap.
    end=arr([465,insidev[-1]])
    up=bz([end,[469,560],[490,749],[537,834]],44)
    outer=bz([up[-1],[379,827],[201,814],[103,794]],48)
    return Polygon(join(v3(s,insidev),up[1:],outer[1:]))
def ventslot(u,t):
    v0=84.;v1=424.
    return boxr(u-49,v0,u+49,v1,17.)
def engine_x(y):return 3158+8*(y/501)**2
def lid_v(u):return 500+29*smooth(3120,4270,u)
def deckshape():
    s=line(3166,4270,78)
    top=bz([(3158,0),(3158,182),(3159,395),(3166,float(lid_v(3166)))],31)
    right=v3(s,lid_v(s))
    pg=Polygon(join(top,right[1:],[[4270,0]]))
    return full(pg).buffer(-23,join_style=2).buffer(23,quad_segs=10)
def deckfn(s,v):
    # Constant shoulder land, dropped central hatch, and high central crown.
    top=bodyfn(s,v)
    z=top[...,2]
    val=18*soft(2800,3230,s)*soft(4390,4130,s)
    z0=section(s)[...,0]-19*(v/535)**2-val
    top[...,2]=z0
    return top
def aftfn(s,v):
    top=bodyfn(s,v);w=av(v)
    b=deckfn(s,v)[...,2]
    t=soft(530,734,w)*soft(4373,3800,s)
    top[...,2]=interp(top[...,2],b,soft(700,541,w)*soft(4450,4260,s))
    return top
enginecrown=cs([(1800,935),(2880,945),(3110,934),(3210,921.5),(3340,906.2),
                (3500,887.1),(3700,863.9),(3900,840.),(4090,817.4),(4260,797.1),(4380,782.1),(4580,757.)],bc_type='natural')
def coachfn(s,v):
    p=bodyfn(s,v)
    w=av(v);z=p[...,2]
    b=enginecrown(s)-11.2*(v/535)**2*soft(4390,4130,s)
    p[...,2]=interp(z,b,soft(659,536,w)*soft(2540,2880,s))
    avalue=soft(3990,4380,s)
    zz=784.-5.2*(w/560)**2+25*soft(526,630,w)-9.8*soft(672,857,w)-.118*(s-4360)
    p[...,2]=interp(p[...,2],zz,avalue*soft(990,821,w))
    p[...,2]-=22*soft(3720,4340,s)*soft(800,950,w)*soft(1190,991,w)
    return p
def cavityshape():
    c=cowl_uv(line(0,1,81))
    sw=glass_sill_uv()
    # Continue to the engine hatch and to the inboard edge of the buttress.
    aft=v3(line(3820,3166,102),lid_v(line(3820,3166,102)))
    return Polygon(join(c,sw[1:],aft,[[3158,0]]))
def halfskin():
    # Use the true profile of the arches where they cross the fore and aft splits.
    f=nose_uv();r=rear_uv()
    front=arches(AX[0],164);front=front[front[:,0]>SFARC+.001]
    rear=arches(AX[1],164);rear=rear[rear[:,0]<SRARC-.001]
    bottom=line(1426,3348,121)
    return Polygon(join(f,sideUV(*front[:-1].T),sideUV(bottom,bottom*0+164),sideUV(*rear[1:].T),sideUV(SRARC,rear_corner_h(SRARC))[None,:],r[::-1]))
def lowercut():
    p=chain(bz([[1459,278],[1770,309],[2204,325],[2445,332]],77),
            bz([[2445,332],[2512,334],[2520,401],[2590,427]],28))
    return p
def rearcut():
    s=brentq(lambda u:archdist(u,427+25*(u-2590)/772,AX[1]),3348,3470)
    return bz([[2590,427],[2798,437],[3080,443],[s,427+25*(s-2590)/772]],69)
def dooredges():
    uv0=[1288.,float(sillv(1288))]
    uv1=[2660.,float(sillv(2660))]
    front=chain(bz([uv0,[1310,905],[1395,931],[1431,1044]],43),
        bz([[1431,1044],[1457,1127],[1462,1232],sideUV(1459,278)],66))
    back=chain(bz([uv1,[2719,931],[2719,1023],[2701,1112]],42),
        bz([[2701,1112],[2683,1196],[2631,1246],sideUV(2590,427)],35))
    lo=sideUV(*lowercut().T)
    return front,lo,back
def sideholecoords():
    d=lowercut()
    lt=cs(d)
    s0=1476.;s1=3052.;s2=2922.
    t=join(line(s0,2422,81)[:-1],line(2422,2590,33)[:-1],line(2590,s1,52))
    def hi(u):return np.where(u<2590,lt(minv(u,2590))-14,413+19*(u-2590)/462)
    def low(u):return 192+28*(u-s0)/(s2-s0)
    lower=line(s0,s2,122)
    p=Polygon(join(v3(t,hi(t)),v3(lower,low(lower))[::-1]))
    return p.buffer(-24,join_style=2).buffer(24,quad_segs=16),hi,low
hole2d,hi,low=sideholecoords()
lattice2d=corner([[2841,405],[3014,412],[2907,237],[2750,234]],18)
def uvshape(p):
    p=shapely.segmentize(p,6)
    return Polygon(sideUV(*polycoords(p).T))
def sillfn(s,v):
    p=bodyfn(s,v)
    h=p[...,2]
    blend=soft(1400,1720,s)*soft(3470,3115,s)
    p[...,1]+=blend*(52*soft(293,195,h)-19*soft(199,138,h))
    return p
def inlet_delta(s,h):
    # Scope the returning lip to the exact recessed section of the rocker.
    a,z=low(s),hi(s)
    b=sat((s-1476)/1530)
    lift=12+18*b
    lower=soft(0,lift,h-a)
    upper=soft(0,15+22*b,z-h)
    stop=3052-130*(432-h)/212
    roll=soft(-2,196,stop-s)
    cut=soft(1476,1608,s)
    return (14+203*b**1.72)*lower*upper*roll*cut
def intake(s,v):
    p=sillfn(s,v)
    p[...,1]-=inlet_delta(s,p[...,2])
    return p
def outlet(s,h):
    return intake(s,height_v(s,h))
def make_shell():
    fullside=halfskin()
    assert fullside.is_valid,shapely.is_valid_reason(fullside)
    exterior=fullside.difference(cavityshape())
    hood_u=line(50,1235,95)
    edge=v3(hood_u,hood_edge(hood_u))
    frontlid=Polygon(join(edge,[[1235,0],[50,0]]))
    hood=full(frontlid.intersection(exterior))
    head=lampshape().intersection(exterior)
    rest=exterior.difference(frontlid).difference(head)
    front,lo,back=dooredges()
    centerline=join(front,lo[1:],back[-2::-1])
    door=Polygon(join(centerline,[[2650,777],[1358,765]]))
    skirtcut=join(lo,sideUV(*rearcut()[1:].T))
    skirt=Polygon(join(skirtcut,[[3405,1633],[3405,1920],[1420,1830],[1420,1370]]))
    # Extend the skirt line past each jamb, intersect with the arches instead of
    # leaving a sliver of body colour at the heel of the door.
    skirt=Polygon(join([sideUV(1380,271)],skirtcut,[sideUV(3460,454)],[[3450,1930],[1380,1930]]))
    wing=Polygon(join([[1286,747]],front,[sideUV(1380,271)],[[1250,1740],[78,1735],[65,385],[1100,350]]))
    doorpg=rest.intersection(door)
    skirtpg=rest.intersection(skirt).difference(doorpg)
    rest=rest.difference(doorpg).difference(skirtpg)
    fore=rest.intersection(wing)
    aft=rest.difference(wing)
    e=deckshape()
    for n,p in [('front hood',hood),('lamp',head),('door',doorpg),('rocker',skirtpg),('front wing',fore),('rear wing',aft)]:
        log(n,[(round(q.area),[round(k) for k in q.bounds]) for q in domains(p) if q.area>1])
    panel('01 Bonnet | front luggage cover',hood,bodyfn,paint,1,12,2.2,8.5,1.65,mirror=False,ret=inside)
    for pg in domains(fore):
        if pg.area>100:panel('02 Front clamshell | fender',pg,bodyfn,paint,1,9.8,1.9,7,1.55,ret=inside)
    for pg in domains(doorpg):
        if pg.area>200:panel('03 Door | outer skin',pg,bodyfn,paint,1,10.5,2.25,10.5,1.85,ret=inside)
    rear=full(max(domains(aft),key=lambda pg:pg.area)).difference(e)
    build_rear(rear)
    skirtpg=max(domains(skirtpg),key=lambda q:q.area)
    make_sills()
    hem('01 Bonnet | perimeter weatherstrip',np.vstack([edge[(hood_u>=116)&(hood_u<1130)]]),3.3,-4.1)
    hem('02 Wing | bumper joint',nose_uv(),3.15,-4.1)
    hem('03 Door | seals',centerline,3.86,-4.7)
    hem('04 Quarter | sill joint',sideUV(*rearcut().T),3.5,-4.1)
    hem('04 Quarter | deck closure',patchline(e,7),3.15,-3.9,fn=coachfn,close=True,mirror=False)
    hem('05 Sill | leading joint',sideUV(line(1426,1459,6),line(275,278,6)),3.4,-4.)
    for ax,label in zip(AX,['Front','Rear']):lip(ax,label)
    return head,e



"""Curved laminated glass, swept pillars, flying roof rails and engine cover."""
def bezier3(a,b,c,d,t):
    t=np.asarray(t)[...,None];s=1-t
    return a*(s*s*s)+3*b*(s*s*t)+3*c*(s*t*t)+d*(t*t*t)
rf_z=cs([(1750,1000),(1890,1055),(1960,1074),(2040,1088),(2170,1099.5),(2375,1105),(2560,1102),(2725,1095),(2900,1086),(3070,1073),(3230,1057)],bc_type='natural')
rf_y=cs([(1850,549),(2010,536),(2180,524),(2370,520),(2590,518),(2860,514),(3070,511),(3180,510)],bc_type='natural')
def roofh(s,y):return rf_z(s)-12.5*(y/520)**2-5.5*(y/520)**6
def roof(s,y):return v3(s,y,roofh(s,y))
def frontroof(t):return 1952+58*t*t
def wind_eval(t,r):
    t,r=np.broadcast_arrays(t,r)
    lower=cowl_uv(r)
    s0,v0=lower[...,0],lower[...,1]
    lo=bodyfn(s0,v0*np.sign(r))
    s1=frontroof(r)
    hi=roof(s1,536.*r)
    # Crown of the windscreen and the slightly converging side posts.
    p=interp(lo,hi,t[...,None])
    p[...,1]+=r*(1-t)*t*(12+22*r*r)
    p[...,2]+=t*(1-t)*(47.-3*r*r)
    return p
def windfn(u,v):return wind_eval(u/850.,v/687.)
def glassform():
    # UV edge and frit borders of windshield.
    pg=boxr(0.,-687.,850.,687.,11)
    panel('06 Windshield | laminated',pg,windfn,wind,1,14,0,0,0,0,mirror=False)
    clear=boxr(41,-662,821,662,25)
    panel('06 Windshield | ceramic mask',pg.difference(clear),windfn,ceramic,1,9,0,0,delta=-.78,mirror=False)
    frame('06 Windshield | outer surround',pg,windfn,5.65,seal,1,-2.45,6.,mirror=False)
    frame('06 Windshield | steel bead',pg.buffer(-6.9),windfn,1.52,graphite,1,.11,7.,mirror=False)
    frame('06 Windshield | primer',clear,windfn,1.6,ceramic,1,-1.5,7.,mirror=False)
    frame('06 Windshield | adhesive',pg.buffer(-9.0),windfn,8.8,black,1,-11.,8.,mirror=False)
    # Lower plenum, just visible at the foot of the glass.
    u=line(-1,1,160);p=wind_eval(0,u)
    g=wind_eval(.034,u)
    grid('06 Windshield | vent trough',[p-[0,0,3],p-[0,0,16],g-[0,0,18],g-[0,0,6]],black,1,mirror=False)
def mainroof():
    # Large painted centre and a separate rolled overhang across the backlight.
    t=line(-1,1,101)
    p=v3(frontroof(t),536*t)
    s=line(2010,3070,92)
    q=v3(s,rf_y(s))
    pg=Polygon(join(p,q[1:],q[::-1]*[1,-1]))
    pg1=pg.intersection(box(1825,-580,2860,580));pg2=pg.difference(pg1)
    panel('07 Roof | centre pressing',pg1,roof,paint,1,13,1.7,9.,1.2,mirror=False,ret=inside)
    panel('07 Roof | rear brow',pg2,roof,paint,1,9,3.8,17.,1.25,mirror=False,ret=inside)
    hem('07 Roof | brow joint',v3(2860,line(-514,514,81)),3.5,-3.6,fn=roof,mirror=False)
    s=line(2010,3070,134)
    hem('07 Roof | inner seam',v3(s,rf_y(s)),3.5,-3.6,fn=roof)
    y=line(-509,509,111)
    z=roofh(3066,y)
    g=v3(3066,y,z)
    grid('07 Roof | brow hem',[g-[0,0,5],g-[0,0,16],g-[3,0,20],g-[10,0,22],g-[50,0,23]],paint,-1,mirror=False)
def edgept(s):
    return v3(s,rf_y(s),roofh(s,rf_y(s)))
def rearbase(s):
    return coachfn(s,lid_v(s)+4)
def pillarspline():
    x=line(0.,1.,51)
    edge=wind_eval(x,1.)
    midway=edgept(line(2010,3070,41))
    end=arr([[3200,520,1036],[3390,531,1008],[3600,540,975],[3810,553,937],[4020,562,892],[4150,566,862],[4260,570,834],[4335,575,824]])
    return cs(join(edge,midway[1:],end),bc_type='natural')
innerpillar=pillarspline()
def railinside(s):
    yz=innerpillar(s)
    p=v3(s,yz[...,0],yz[...,1])
    q=rearbase(s)
    return interp(p,q,soft(4152,4333,s)[...,None])
def railcurve():
    return cs([
        sill(1350),[1420,828,739],[1630,762,833],[1890,672,950],[1980,642,990],
        [2070,615,1021],[2190,599,1041],[2380,592,1048],[2550,591,1046],
        [2670,594,1039],[2830,603,1021],[3050,620,992],[3270,648,955],
        [3540,693,907],[3680,719,884],[3772,747,867.5],sill(3820)],bc_type='natural')
rail_spl=railcurve()
def outerpillar(s):
    yz=rail_spl(s)
    return v3(s,yz[...,0],yz[...,1])
def railoutside(s):
    u=s+62*(1-soft(1288,2180,s))
    p=outerpillar(minv(3820.,u))
    d=maxv(0.,s-3820.)
    y=770.+93.*(1.-np.exp(-d/170.))
    q=coachfn(s,findv(s,y))
    return np.where((s>3820)[...,None],q,p)
def pillarfn(s,d):
    s,d=np.broadcast_arrays(s,d)
    lo=railinside(s);hi=railoutside(s)
    w=hi[...,1]-lo[...,1];h=hi[...,2]-lo[...,2]
    t=d/92.
    across=soft(1820,2180,s)
    k=soft(3040,3570,s)
    fall=soft(3668,3980,s)
    # The A pillars start flat with the windscreen and roll at the quarter panes.
    c1=interp(lo,hi,.325);c2=interp(lo,hi,.705)
    c1[...,1]+=w*interp(.074,.118,across)*(1-fall)
    c2[...,1]+=w*interp(.067,.121,across)*(1-fall)
    c1[...,2]-=h*(.234-.057*fall)
    c2[...,2]-=h*(.241+.026*k-.485*fall)
    p=bezier3(lo,c1,c2,hi,t)
    # The outside edge sinks tangentially into the rear clamshell.
    if np.any(s>3510.):
        g=coachfn(s,findv(s,p[...,1]))
        rg=soft(3812,4020,s)*smooth(.265,.995,t)
        rg=maxv(rg,soft(3990,4330,s))
        g[...,2]-=1.37*(soft(3775,3890,s)*soft(.81,1.,t)+soft(4240,4332,s))
        p=interp(p,g,rg[...,None])
    return p
def roofrails():
    panel('07 Roof | door frame',box(1288,0,2603,92),pillarfn,paint,1,6.5,1.85,10.,1.15,ret=inside)
    dd=line(.0,92.,36)
    a=pillarfn(dd*0.+1289.,dd)
    b=sill(a[:,0])
    b[:,2]-=3.82
    grid('07 Roof | corner return',[a-[0,0,1.5],interp(a,b,.47)-[2.,1.,.4],b],inside,'y')
    tube('07 Roof | cowl seal',b+[0.,0.,1.8],3.7,seal,up=[0,0,1])
    # One connected sweeping post, including the entire haunch transition.
    ss=join(line(2605.,3480.,106)[:-1],line(3480.,4329.,193))
    ds=line(.23,92.,37)
    square('07 Roof | sail post',pillarfn,ss,ds,paint,1)
    g=pillarfn(ss,ss*0.+92.)
    nr=normfn(pillarfn,ss,ss*0.+91.7)
    side=unit(pillarfn(ss,ss*0.+92.)-pillarfn(ss,ss*0.+90.))
    # The moulding ends at the tip of the side opening.
    take=ss<3820
    tang=g[take];dd=side[take];nn=nr[take]
    grid('07 Roof | outer radius',[tang,tang+dd*.94-nn*.35,tang+dd*1.38-nn,tang+dd*1.4-nn*2.55,tang+dd*.9-nn*7.3],paint,-1)
    post0=pillarfn(ss[0],ds)
    grid('07 Roof | sail end',[post0,post0-[.53,0,1.9],post0-[.6,1.,6.8]],inside,-1)
    hem('07 Roof | transverse reveal',v3(2603,line(1,92,18)),3.25,-3.6,fn=pillarfn)
    # Inboard return from the backlight to the aft end of the engine cover.
    xl=line(3045,4326,189)
    q0=railinside(xl)
    q1=rearbase(xl)
    q1[:,2]-=2.1
    q0=pillarfn(xl,xl*0.)
    w=q0[:,2]-q1[:,2]
    profile=[]
    for f,shift in [(0,.001),(.008,-.006),(.025,-.012),(.08,-.017),(.15,-.013),(.65,.013),(.87,.016),(.95,.029),(.99,.063),(1,.123)]:
        p=interp(q0,q1,f)
        p[:,1]+=shift*w
        profile.append(p)
    grid('07 Roof | buttress channels',profile,paint,-1)
    tube('07 Roof | rail crown',q0[:-2]-[0.,0.,1.6],np.minimum(3.2,1.12+np.maximum(0,w[:-2])*.017),paint,up=[0,1,0])
    tube('07 Roof | deck seal',q1[xl<4264]-[0.,1.,1.],3.9,shadow,up=[0,1,0])
def sidewindow(s,z):
    # Slightly convex side windows. All side frit strips and extrusions are
    # evaluated on this same surface.
    s,z=np.broadcast_arrays(s,z)
    g=outerpillar(s);b=sill(s)
    dz=maxv(g[...,2]-b[...,2],.01)
    r=np.clip((z-b[...,2])/dz,-.05,1.05)
    y=interp(b[...,1],g[...,1],r)+.184*r*(1-r)*dz
    return v3(s,y,z)
def twindow():
    low=sill(line(1350,3820,186));hi=outerpillar(line(1350,3820,186))
    return Polygon(join(low[:,[0,2]],hi[-2:0:-1,[0,2]])).buffer(0.)
def sideframes():
    glass=twindow()
    bspline=chain(bz([[2666,748],[2663,844],[2640,1002],[2592,1060]],53))
    door=Polygon(join(bspline,[[1290,1180],[1290,602],[2650,627]]))
    split=chain(bz([[3099,737],[3050,882],[2865,981],[2692,1062]],54))
    aft=Polygon(join(split,[[2840,1120],[3835,1120],[3910,744]]))
    frames=glass.intersection(LineString(bspline).buffer(14,cap_style=2))
    aftglass=glass.intersection(aft)
    for pg,tag in [(glass.intersection(door),'door pane'),(glass.difference(door).difference(aft),'fixed quarter')]:
        pg=pg.buffer(-4.1,join_style=2).buffer(2.,quad_segs=9)
        panel('08 Glazing | '+tag,pg,sidewindow,sideglass,-1,11)
        q=pg.buffer(-13.5,join_style=2)
        q=q.buffer(-20.,join_style=2).buffer(20.,quad_segs=10)
        panel('08 Glazing | '+tag+' frit',pg.difference(q),sidewindow,ceramic,-1,9,delta=-1.15)
        frame('08 Glazing | '+tag+' lip',pg,sidewindow,3.5,seal,-1,-.7)
        frame('08 Glazing | '+tag+' backing',pg.buffer(-3),sidewindow,5.5,black,-1,-6.8)
    panel('08 Glazing | B post',frames,sidewindow,piano,-1,6,2.65,11.,0.,3.,ret=black)
    ribbon('08 Glazing | B post seal',bspline[7:-4],sidewindow,3.15,seal,-1,3.2)
    # Rear air scoop under the buttress. It narrows to a radiused black return.
    pg=aftglass.buffer(-9.35,join_style=2).buffer(9.27,quad_segs=10)
    # Fill the narrowing tail of the opening in body colour.
    tip=aftglass.difference(pg.buffer(.04)).intersection(box(3570.,788.,3824.,922.))
    # Roll the corner into the haunch in the last 40 mm of the triangular aperture.
    def tipfn(s,h):
        p=sidewindow(s,h)
        q=sill(s)
        p[...,1]+=1.12*soft(3720.,3796.,s)
        p[...,2]-=1.36*soft(3730.,3815.,s)
        return p
    patch=tip.intersection(box(3700.,796.,3819.85,926.)).buffer(.36).buffer(-.21)
    panel('08 Sail | tip radius',patch,tipfn,paint,-1,1.85,delta=.08)
    def relief(s,z):
        p=sidewindow(s,z)
        p[...,1]-=smooth(2820,3630,s)*44.*soft(3818,3550,s)
        return p
    panel('08 Sail | shadow',pg.buffer(-.65),sidewindow,void,-1,7.8,delta=-59.)
    panel('08 Sail | inset',pg,relief,black,-1,7.,1.2,8.,delta=1.0)
    a=patchline(pg,5.)
    p=sidewindow(*a.T)
    q=relief(*a.T)
    grid('08 Sail | scoop return',[p+[0,.55,0],interp(p,q,.2)-[0,1.55,0],q-[0,2.,0]],seal,1,xcyc=True)
    frame('08 Sail | scoop reveal',pg,sidewindow,3.6,black,-1,-.93,3.)
    frame('08 Sail | sharp bead',pg.buffer(-1.9),sidewindow,.85,graphite,-1,.61,3.)
    linepg=glass.intersection(LineString(split).buffer(10.5))
    panel('08 Sail | return',linepg,sidewindow,graphite,-1,5.,1.3,8.4,delta=1.8)
    # The rubber waist strips sit flush above the coachwork.
    if '--report' in sys.argv:log('Rear opening tip',pg.bounds)
    end=3044.
    for x0,x1,nam in [(1351,2657,'door'),(2660,end,'quarter')]:
        t=line(x0,x1,146)
        p=sill(t)
        tube('08 Glazing | '+nam+' waist',p-[0,1.25,1.1],(5.8,5.1),seal,up=[0,0,1])
        tube('08 Glazing | '+nam+' rail',p+[0,2.5,.9],1.38,graphite,up=[0,0,1])
        q=outerpillar(t)
        tube('08 Glazing | '+nam+' roof channel',q-[0,1.9,1.9],5.35,seal,up=[0,0,1])
    frame('08 Glazing | aperture backer',glass.difference(aft).buffer(-11.).buffer(4.),sidewindow,7.,black,-1,-8.2,9)
def backwin(y,t):
    r=y/520
    bot=coachfn(engine_x(y),y*500/520)
    top=roof(3018+7*r*r,y*504/520)
    top[...,2]-=21.
    p=interp(bot,top,(t/193)[...,None]);p[...,0]+=6.3*(t/193)*(1.-t/193)
    return p
def engine_cover(e):
    # Recessed near-vertical rear glass, in a pressed shadow box.
    w=boxr(-520,0,520,193,8)
    panel('09 Backlight | glass',w,backwin,backglass,1,10,mirror=False)
    panel('09 Backlight | ceramic mask',w.difference(boxr(-496,21,496,177,24)),backwin,ceramic,1,8,delta=-1,mirror=False)
    frame('09 Backlight | surround',w,backwin,6.6,seal,1,-1.,5.,mirror=False)
    frame('09 Backlight | bedding',w.buffer(-3),backwin,9.8,black,1,-10.,6.,mirror=False)
    slots=[]
    for i,u in enumerate([3386,3617,3848]):
        q=ventslot(u,0);slots.append(q)
        panel('10 Engine lid | vent shadow %d'%(i+1),q,coachfn,void,1,17.,delta=-31)
        wall('10 Engine lid | vent reveal %d'%(i+1),q,coachfn,arr([0,0,-35]),inside,5.,delta=-3)
        frame('10 Engine lid | vent retainer %d'%(i+1),q.buffer(-4),coachfn,3.1,black,1,-21.,5.)
        screen('10 Engine lid | vent mesh %d'%(i+1),q.buffer(-3),coachfn,9.7,.72,grill,-21,sgn=1,step=35)
    panel('10 Engine lid | vented skin',e.difference(full(shapely.union_all(slots))),coachfn,paint,1,10.8,3.7,10.,1.5,mirror=False,ret=inside)
def canopy():
    glassform()
    mainroof()
    roofrails()
    sideframes()
    engine_cover(lid)



# Profiles measured around the curved perimeter of the nose.
def f_seam():
    v=line(0,VFARC,1551)
    top=bodyfn(start_s(v),v)
    length=np.r_[0,np.cumsum(l2(np.diff(top[:,:2],axis=0)))]
    return CubicSpline(length,top),length[-1]
fedge,FL=f_seam()
if '--report' in sys.argv:
    for t in [0,300,500,725,770,815,840,860,880,900,920,950,975,1000,1030,1080,1160,1250,1350,1450,FL]:
        log('Seam',t,np.round(fedge(t),1))


def symcurve(data):
    d=arr(data);n=d.shape[1];q=d[-1:0:-1].copy();q[:,0]*=-1;q[:,2]*=-1
    return cs(join(q,d),bc_type='natural')
fcrease=symcurve([
    (0,0,0),(300,3.25,300),(565,12.,563),(715,24.,707),(784,42,769),
    (842,78,817),(895,129,860),(953,197,900),(1030,282,929),(1150,420,951),
    (1260,538,963),(1360,637,970),(FL,760.067,977.3)])
nose_dp=cs([(110,.68),(145,.528),(158,.469),(175,.412),(248,.226),(314,.095),(338,.041),(346,.015),(351,0),(356,.019),(368,.115),(397,.397),(430,.72),(457,1.),(475,1.16)],bc_type='natural')
def nosefn(t,h):
    t,h=np.broadcast_arrays(t,h);a=av(t)
    q=fedge(a)
    w=fcrease(t)
    # Profile break, running out before the front wheel arch.
    z=q[...,2];r=smooth(708,1010,a)
    dp=nose_dp(457+(h-z)*(1.+.232*r))
    k=soft(987,704,a)
    sx=interp(w[...,0],q[...,0],dp)
    sy=interp(w[...,1],np.sign(t)*q[...,1],dp)
    # A continuous lower draw across the bumper corners.
    sy-=np.sign(t)*soft(336,144,h)*(6*smooth(250,820,a)+11*soft(810,1115,a))
    sx+=soft(266,145,h)*soft(745,928,a)*14
    # The inner cheek flows into the intake, disappearing beneath the small
    # shelf above the aperture and sweeping out into the lower splitter.
    draw=soft(293.,431.,a)**1.15*soft(508.,427.,a)
    draw*=soft(300.3,283.4,h)*soft(141.,172.,h)
    sx=interp(sx,114.+48.*(a/837.)**3.65,draw)
    st=q[...,0]
    # Where the bumper flows back into the wheel arch use the original section.
    yt=atside(st,h)[...,1]
    blend=soft(920,1330,a)
    return v3(interp(sx,st,blend),interp(sy,np.sign(t)*yt,blend),h)
def front_v(s):
    d=line(1190,FL,380)
    return CubicSpline(fedge(d)[:,0],d)(s)
def front_shape():
    t=line(0,FL,244)
    ax=AX[0];x,z,rx,rz,_,_=ax
    h=line(z,seam_z(SFARC),52)
    s=x-rx*(1-(av(h-z)/rz)**2.10)**(1/2.10)
    bottom=arr([[front_v(x-rx),164],[1050,164],[925,164],[851,164],[378,164],[320,159],[291,148],[0,148]])
    return pairx(Polygon(join(v3(t,fedge(t)[...,2]),v3(front_v(s),h)[-2::-1],bottom)))
def cornerlight():return corner([[388,377],[769,380],[798,431],[405,434]],6.)
def frontduct():
    # A swept lip with the inner jamb already rolled into the painted shell.
    aa=chain(bz([[407.,160.],[498.,160.],[677.,161.],[840.,161.]],55),
             bz([[840.,161.],[854.,161.],[854.,166.],[849.,180.]],16),
             bz([[849.,180.],[841.,206.],[829.,243.],[815.,273.]],24),
             bz([[815.,273.],[808.,291.],[803.,295.],[775.,295.]],15),
             bz([[775.,295.],[626.,295.],[529.,297.],[432.,297.]],35),
             bz([[432.,297.],[415.,297.],[408.,293.],[408.,279.]],17),
             bz([[408.,279.],[408.,243.],[409.,207.],[407.,160.]],43))
    return Polygon(aa)
def fog_back(t,h):
    q=nosefn(t,h)
    q[...,0]=112+48*(t/837.)**3.65
    return q
def fog_slot():return corner([[413,165],[848,165],[805,290],[411,292]],10.3)
def fog_tunnel(vent):
    uv=patchline(vent,3.8)
    t,h=uv.T
    p=nosefn(t,h)-normfn(nosefn,t,h,-1)*2.4
    # A sheet of tangentially swept paint, fading into the mesh carrier.
    x=t+5.1*soft(501.,409.,t)
    z=h-5.2*soft(266.,297.,h)+5.9*soft(184,160,h)
    q=fog_back(x,z)
    q[...,0]+=3.1
    c1=interp(p,q,.21)
    c2=interp(p,q,.83)
    c1[...,1]-=soft(507,410,t)*1.4
    c2[...,1]-=soft(512,390,t)*.87
    grid('11 Nose | air duct',[bezier3(p,c1,c2,q,k) for k in line(0,1,15)],paint,1,xcyc=True)
def ductwall(name,pg,fn,back,m=paint,height=0,step=5,sgn=-1):
    p=patchline(pg,step)
    a=fn(*p.T)-normfn(fn,*p.T,sgn)*height
    b=back(*p.T)
    vd=[]
    for f in [0,.05,.16,.74,.94,1.0]:vd.append(interp(a,b,f))
    grid(name,vd,m,1,xcyc=True)
def front_valance():
    slot=cornerlight();vent=frontduct()
    p=front_shape().difference(pairx(slot)).difference(pairx(vent))
    hh=line(127,508,1200)
    aa=nosefn(0.,hh);du=np.r_[0.,np.cumsum(l2(np.diff(aa,axis=0)))]
    du+=18.4*smooth(340,360,hh)
    du+=36.8*smooth(276,304,hh)
    hu=CubicSpline(hh,du);uh=CubicSpline(du,hh)
    pat=shapely.transform(shapely.segmentize(p,1.48),lambda uv:v3(uv[:,0],hu(uv[:,1])))
    panel('11 Nose | front apron',pat,lambda u,v:nosefn(u,uh(v)),paint,-1,4.25,2.3,8.0,1.2,ret=inside,mirror=False)
    # Shallow return to the carbon lip along the outer intakes.
    fog_tunnel(vent)
    vent=fog_slot()
    panel('11 Nose | air duct shadow',vent.buffer(.5),fog_back,void,-1,10.,delta=-4.7)
    frame('11 Nose | intake moulding',vent.buffer(-4.),fog_back,4.2,black,-1,-.2,5.)
    screen('11 Nose | intake screen',vent.buffer(-5),fog_back,13.,.65,grill,-2.4,sgn=-1,diag=1.22,step=28)
    frame('11 Nose | lamp pocket',slot,nosefn,3.,inside,-1,-3.5)
    return slot
def splitters():
    profile=chain(
        bz([[30,327],[31,492],[41,679],[50,740]],47),
        bz([[50,740],[62,838],[172,917],[284,941]],41),
        bz([[284,941],[330,951],[357,951],[382,939]],19))
    edge=Polygon(join(profile,[[451,878],[416,654],[330,360],[179,324],[62,313]]))
    edge=edge.buffer(-12.,join_style=2).buffer(12.,quad_segs=6)
    def blade(s,y):
        return v3(s,y,166.+8*(y/956)**4+2*soft(160,340,s))
    # Twin front blades with the leading edge completely wrapped.
    panel('12 Aero | front carbon lip',edge,blade,carbon,1,11.,4.5,26.,0.,uvfn=lambda s,y:weave(v3(s,y),16.8))
    panel('12 Aero | front lip underside',edge.buffer(-1.),blade,black,-1,24.,delta=25.75)
    a=profile[1:-3]
    q=blade(*a.T)
    t=np.r_[0,np.cumsum(l2(np.diff(q,axis=0)))]
    tang=unit(np.gradient(q,axis=0))
    out=unit(cross([0,0,1],tang))
    g=line(0.,1.,8)[:,None,None]
    tex=weave(v3(t,t*0),17.,0)
    grid('12 Aero | front edge',q[None,:,:]+[0,0,-3.8]-[0,0,1]*g*21.9+out[None,:,:]*(.36+.31*sin(pi*g)),carbon,1,uv=tex[None,:,:]+g*[0,21.9/17.])
    # Long small sill wing with a rolled leading radius at each wheel arch.
    d=line(1428,3345,166)
    d,y,_=skirt_map(d,d*0.+1.).T
    q=v3(d,y+3)
    pg=Polygon(join(q,[[3345,781],[1428,782]]))
    def sillwing(s,y):
        return v3(s,y,166.0+2.6*soft(1370,3330,s)+.6*(y-720)/300)
    panel('12 Aero | carbon sill',pg,sillwing,carbon,1,17.,3.5,26.0,0.,uvfn=lambda s,y:weave(v3(s,y),18.7))
    panel('12 Aero | sill underside',pg.buffer(-1),sillwing,black,-1,25.,delta=25.85)
    pts=sillwing(d,y+3)
    tex=weave(v3(d,d*0),16.4,0)
    z=line(.0,1.,6)[:,None,None]
    grid('12 Aero | sill edge',pts[None,:,:]+[0,0,-3.8]-[0,0,1]*z*21.4+arr([0,1,0])*.58*sin(pi*z),carbon,1,uv=tex[None,:,:]+z*[0,21.4/16.4])
    # Carbon rail under each front wing to tie the lip to the wheel aperture.
    q=line(299,714,62)
    g=atside(q,q*0+166)
    g[:,1]=interp(939.,g[:,1],smooth(299,553,q))
    grid('12 Aero | front rail',[g,g-[0,.25,6],g-[0,2.8,14.3],g-[0,48,17.]],carbon,1,
        uv=np.stack([weave(v3(q,q*0-h),17.5) for h in (0,6,14,52)]))



"""Continuous rollover, rear lamp buckets, central carbon fascia, bumper and exhaust."""
# Perimeter parameter from the centre of the rear face to the wheel-arch return.
def rear_top(a):return coachfn(rear_join(a),a)
def seam_ta():
    p=rear_top(VREAR)
    # The nearly vertical wall has a light draft; the break sweeps up around each corner.
    return symcurve([
        [0,4465,0,490],[350,4464.2,350,490],[570,4462.8,570,490],
        [768,4456.4,768,490],[855,4449.1,855,490],[904,4440.3,903,490.8],
        [937,4428,933,494.8],[965,4409.1,957.4,499],[1000,4377,978.5,498.8],
        [1050,4328,995.,494],[1110,4272.3,1005.3,488],
        [1190,4200,1008.4,482],[VREAR,*p],[1335,4080.3,1011.6,477.2],[1370,4051.5,1014.9,477.]])
tailedge=seam_ta()
def rump(t,d):
    t,d=np.broadcast_arrays(t,d);k=av(t)
    a=tailedge(t);p=rear_top(t)
    def face(j):
        return a+v3(-.021*j-.000178*j*j,.00002*t*j,j)
    # End of the vertical land, extending farther down at the rolled corners.
    lim=226.5*(1-soft(849,1069,k))
    b=face(lim)
    r=sat((d-lim)/(339.-lim))
    # A tangent continuation into the main rear quarter surface.
    x=rear_join(t)
    g=(coachfn(x+.14,t)-coachfn(x-.14,t))/.28
    weight=minv(l2(p-b)*.52,(339.-lim)*.53)
    c=p+g*weight[...,None]
    f=interp(.34,.39,soft(894,1040,k))*(339.-lim)
    e=b+v3((-.021-.000356*lim)*f,.00002*t*f,f)
    e=interp(e,interp(b,p,.37),soft(1020,1243,k)[...,None])
    q=bezier3(b,e,c,p,r)
    return np.where((d<=lim)[...,None],face(d),q)
def continuous_rear(x,v):
    x,v=np.broadcast_arrays(x,v)
    ext=x-rear_join(v)
    p=coachfn(minv(x,rear_join(v)),v)
    mask=ext>0.
    if mask.any():p[mask]=rump(v[mask],339.-ext[mask])
    return p
def build_rear(pg):
    # The cap, haunches and quarter shoulders are one continuous skin.
    edge=rear_uv()
    u0=join(edge[:0:-1]*[1,-1],edge)
    u1=u0+[339,0]
    ext=Polygon(join(u0-[.045,0],u1[::-1]))
    profile=pg.union(ext)
    def trans(p):return v3(rear_join(p[:,0])+339.-p[:,1],p[:,0])
    holes=pairx(rearcarrier()).union(rearcenter()).buffer(0)
    holes=holes.union(box(-571,-12,571,8.))
    holes=holes.union(pairx(box(567,-12,879,2.3)))
    profile=profile.difference(shapely.transform(shapely.segmentize(holes,4),trans))
    panel('04 Rear clamshell | haunches and tail',max(domains(profile),key=lambda p:p.area),continuous_rear,paint,1,8.85,1.9,8.5,1.55,mirror=False,ret=inside)
def rearcarrier():
    q0=bz([[570.,0],[737.,0],[835.,.2],[893,3]],42)
    q1=bz([q0[-1],[966,6],[987,38],[971,117]],28)
    q2=bz([q1[-1],[946,213],[924,228],[856,231]],27)
    q3=bz([q2[-1],[785,235],[678,237],[618,238]],26)
    q4=bz([q3[-1],[594,238],[590,219],[570,204]],12)
    return Polygon(chain(q0,q1,q2,q3,q4))
def rearcenter():return boxr(-570,0,570,205,3)
def taillight_pg(y):
    return ellipse(y,120.,81.5,81.5,124)
def rearcap():
    carrier=rearcarrier();center=rearcenter()
    env=box(-VREAR+.5,0,VREAR-.5,339)
    plate=carrier.difference(taillight_pg(680)).difference(taillight_pg(850))
    panel('13 Tail | lamp surround',plate,rump,paint,1,6.6,2.1,10.,1.4,ret=inside)
    panel('13 Tail | carbon fascia',center,rump,carbon,1,8,2.,10.,1.3,delta=-.2,mirror=False,uvfn=lambda t,d:weave(v3(-t,d),21.8,0.))
    frame('13 Tail | surround gasket',carrier,rump,3.35,shadow,1,-4.05)
    frame('13 Tail | fascia edging',center,rump,3.6,black,1,-4.2,mirror=False)
    for y in [680,850]:frame('13 Tail | bucket liner',taillight_pg(y),rump,3.6,shadow,1,-4.5,4.)
# Rear bumper: a deep moulded central recess, two ventilation throats, a
# polished lip at the turn-under, and a narrow curved exhaust cutaway.
skirt_dx=cs([(115,-193),(145,-162),(164,-133),(182,-100),(212,-65),
             (243,-33),(261,-19),(274,-13.2),(286,-13.8),(308,-17.5),
             (383,-7.4),(440,2.5),(454,4.58),(477,4.45),(490,0),(502,-3.6)],bc_type='natural')
stepin=cs([(240,0),(264,0),(275,1),(282,6),(286,16),(289,35),(293,58),(302,70),(318,76),(366,78),(410,68),(422,58),(429,42),(436,17),(442,4),(449,.2),(469,0),(488,0)],bc_type='natural')
def bumper(t,h):
    t,h=np.broadcast_arrays(t,h);a=av(t)
    p=tailedge(t)
    # Lateral easing of the cove lets it wrap into the vent without a vertical shut.
    inset=stepin(np.clip(h,240,488))*soft(974,816,a)
    dx=skirt_dx(h)*soft(1210,838,a)-inset
    dx-=soft(328,254,h)*soft(294,224,a)*soft(90,176,a)*10
    # Front edge of the lower return is flush with the arch and rising outboard.
    dx-=soft(408,159,h)*soft(875,1050,a)*soft(1270,1110,a)*45.
    x=p[...,0]+dx
    y=p[...,1]-np.sign(t)*(soft(400,170,h)*soft(565,1060,a)*39+soft(305,169,h)*soft(720,1085,a)*29.)
    mask=soft(1070,1290,a)
    # Fade to the rear fender at the seam.
    vv=atside(p[...,0],h)[...,1]
    x=interp(x,p[...,0],mask)
    y=interp(y,np.sign(t)*vv,mask)
    dy=tailedge(t)[...,2]-490
    return v3(x,y,h+dy*soft(330,490,h))
def rearshape():
    x,h,rx,rz,*_=AX[1]
    a=line(0,VREAR,231)
    p=arr([[0,243],[112,243],[132,236],[142,225],[167,158],[241,158],[289,172],
           [515,180],[807,187],[980,195],[1090,195],[1178,186],[1240,175],[1320,164]])
    # Exhaust reveal. Its lower corners form two small body-coloured fins.
    a0=chain(bz([[0,268],[65,268],[104,268],[124,263]],21),
             bz([[124,263],[148,257],[153,163],[170,158]],24),
             bz([[170,158],[186,156],[224,156],[242,159]],12),
             bz([[242,159],[263,165],[273,176],[307,176]],12))
    a1=path([a0[-1],[460,177],[683,181.5],[860,187],[995,210],
              [1108,219],[1219,207.8],[1320.,197.]],75)
    # Extend to the wheel lip at the rear edge of the opening.
    fit=line(1200,1375,240)
    inv=CubicSpline(tailedge(fit)[::-1,0],fit[::-1])
    hh=line(h,rear_corner_h(SRARC),48)
    k=x+rx*(1-(av(hh-h)/rz)**2.10)**(1/2.1)
    arch=v3(inv(k),hh+(490-tailedge(inv(k))[:,2])*soft(330,490,hh))
    a1[-1,0]=arch[0,0]
    return pairx(Polygon(join(a0[:-1],a1,arch,[[arch[-1,0],490.],[0,490.]])))
def outlet_pg():
    return corner([[427,295],[886,295],[968,440],[539,440]],23)
def reargrille(t,h):
    p=tailedge(t)
    yy=interp(p[...,1],t*.995,.26)
    return v3(4363.-(t/950)**4*35.,yy,h+.5)
def rear_bumper():
    vent=outlet_pg()
    p=rearshape().difference(pairx(vent))
    hh=line(116,507,800)
    p3=bumper(hh*0.,hh)
    vv=np.r_[0.,np.cumsum(l2(np.diff(p3,axis=0)))]
    cv=CubicSpline(hh,vv);vi=CubicSpline(vv,hh)
    dev=lambda fn:shapely.transform(shapely.segmentize(fn,2.25),lambda uv:v3(uv[:,0],cv(uv[:,1])))
    bend=lambda t,v:bumper(t,vi(v))
    panel('14 Bumper | rear skirt',dev(p),bend,paint,1,6.3,3.15,9.,1.55,ret=inside,mirror=False)
    panel('14 Bumper | aperture lips',dev(vent.buffer(10.5).difference(vent.buffer(-2.))),bend,paint,1,4.8,1.25,6,delta=-3.7)
    ductwall('14 Bumper | cooler outlet',vent,bumper,reargrille,paint,2.9,sgn=1)
    panel('14 Bumper | cooler shadow',vent.buffer(1),reargrille,void,1,14.,delta=-5.)
    frame('14 Bumper | outlet trim',vent.buffer(-3.85),reargrille,4.6,seal,1,-.7,4.)
    screen('14 Bumper | expanded mesh',vent.buffer(-6.7),reargrille,12.8,.83,grill,-1.1,sgn=1,diag=1.19,step=38)
    # Pressed centre panel joints terminate at the vents.
    for r in [line(445.7,489,12),line(185,287.,25)]:
        ribbon('14 Bumper | panel break',v3(r*0+570,r),bumper,1.2,shadow,1,-.33)
    p=line(0,VREAR,221)
    ribbon('14 Bumper | cap separation',v3(p,p*0+490),bumper,4.15,shadow,1,-4.88)
    e=line(VREAR,1362,42)
    ribbon('14 Bumper | arch return',v3(e,e*0+490),bumper,3.9,shadow,1,-4.36)
def pipes():
    # Twin rolled stainless tips, with a dark perforated inner sleeve.
    a=arr([0,1.,0]);b=arr([0,0.,1.]);c=arr([4453.,61.,196.])
    lathe('15 Exhaust | spun tip',c,a,b,[(51.,-214),(51.5,-118),(54.2,-101),(54.2,-4),(53.95,-2.55),(53.2,-1.2),(52.,-.4),(50.4,-.13),(49.1,-.85),(48.25,-2.5),(48.3,-5.9),(49,-11.5),(50,-101),(49,-178)],exhaust,92)
    lathe('15 Exhaust | inner sleeve',c,a,b,[(48.4,-6),(48.5,-9),(48.35,-26),(46.,-77),(42.,-185)],exinner,88)
    lathe('15 Exhaust | soot',c,a,b,[(47.15,-32),(40.,-75),(38.,-126),(30.,-172)],void,70)
    cap('15 Exhaust | throat',c-[162,0,0],a,b,39,void)
    tor('15 Exhaust | rolled rim',c-[1.58,0,0],a,b,51.55,1.32,bright,96)
    tor('15 Exhaust | weld',c-[98,0,0],a,b,53.,1.45,exinner,80)
    # Shallow moulded tabs either side of the exhaust recess.
    plaque=boxr(19,269.2,89,279.45,3.55)
    panel('15 Exhaust | access cap',plaque,bumper,paint,1,3.25,.76,1.8,delta=1.28)
    frame('15 Exhaust | cover line',plaque.buffer(.7),bumper,.65,inside,1,.0,step=3.9)
    # Dark tunnel above the outlets, recessed into the valance.
    p=corner([[-166,149],[-135,266],[135,266],[166,149]],13)
    panel('15 Exhaust | tunnel shadow',p,lambda y,h:v3(4280.,y,h),void,1,24,mirror=False)
    ty=line(-138,138,52)
    grid('15 Exhaust | heat shield',[v3(x,ty,z-7.5*(ty/138)**8) for x,z in [(4280,266),(4320,266),(4387,265),(4434,262)]],graphite,1,mirror=False)
def tail():
    rearcap()
    rear_bumper()
    pipes()



"""Continuous side duct. Sweep across the return radii and along the car."""
def ztopcut():
    return cs(join([[1390,271.9],[1426.,275.]],lowercut(),rearcut()[1:],[[3440.,453.7]]))
upperlimit=ztopcut()
flange=cs([(1380,941.),(1426,941.),(1660,939.),(2060,942.),(2520,951.),(2900,967.),(3160,982.),(3350,996.),(3400,1001.)])
def make_cross():
    # Radial section in four basis functions: position of lower and upper lips,
    # a small offset in height, and the normalized depth of the draw.
    return cs([
      (-20, 1,0,-51,0), (0,1,0,-33,0.),(17,1,0,-18,0.), (28,1,0,-8,0.),
      (34,1,0,-3,.002), (40,1,0,.6,.021),(46,1,0,2.4,.056),
      (58,1,0,3.45,.144),(94,1,0,5.9,.416),(132,1,0,8.3,.703),
      (154,1,0,10.3,.865),(164,1,0,12.8,.931),(172,1,0,16.8,.974),
      (179,1,0,22.,.995),(189,1,0,28.,1.),(216,.826,.174,19.4,1.006),
      (255,.5,.5,1.,1.01),(294,.174,.826,-17.5,1.006),(321,0,1,-26.,1.),
      (331,0,1,-19.,.994),(338,0,1,-13.5,.968),(346,0,1,-9.9,.919),
      (358,0,1,-8,.84),(393,0,1,-5.5,.577),(453,0,1,-2.1,.128),
      (464,0,1,-1.03,.058),(470,0,1,1.5,.022),(475,0,1,4.3,.004),
      (480,0,1,8.,.0),(486,0,1,13,.0),(499,0,1,24,.0)],
      bc_type='natural')
profile_curve=make_cross()
def skirtface(x,h,station=None):
    land=atside(x,upperlimit(x))[...,1]
    ybase=flange(x)
    q=sat((h-163.8)/(upperlimit(x)-163.8))
    y=interp(ybase,land,q)+4.15*q*(1.-q)*4.0
    y-=7*soft(189,160,h)
    if station is None:station=x
    y=interp(y,atside(x,h)[...,1],maxv(soft(1630,1426,station),soft(3160,3348,station)))
    return v3(x,y,h)
def skirt_map(s,d):
    s,d=np.broadcast_arrays(s,d)
    a,b,c,w=profile_curve(d).transpose((-1,)+tuple(range(d.ndim)))
    t0=soft(2550,2840,s)*soft(3320,3070,s)
    f=(b-.5)+c/208.
    x=s+111*t0*f
    lo=197.+24.*smooth(1430.,3030.,x)
    hi=upperlimit(x)-14.7
    # Adjust the lip positions to match the front heel and rear wheel arch.
    h=lo*a+hi*b+c-(lo-164.-33)*soft(36,0,d)
    add=soft(3210,3348,s)
    x+=add*372.*(1.-(1.-sat((h-329.)/362.)**2.1)**(1/2.1))
    hi=upperlimit(x)-14.65
    h=lo*a+hi*b+c-(lo-164.-33)*soft(36,0,d)
    # Cambered outer face. Draw in progressively from the front heel.
    y=skirtface(x,h,s)[...,1]
    # Radius of the mouth wraps forward at the two corners.
    amp=(.15+.85*sat((s-1440.)/1460.))*smooth(1429,1860,s)
    taper=soft(3011.,2870.,s+49*smooth(140,37,d)+52*smooth(394,476,d))
    dep=143.*amp*taper
    return v3(x,y-w*dep,h)
def sillfn(s,v):
    h=height(s,v)
    return skirt_map(s,(h-164)*1.1)
def make_sills():
    # Only the actual mesh aperture interrupts the surface.
    region=box(1426.,0.,3348.,486.)
    throat=corner([[2890,155],[2979,98],[2985,425],[2890,374]],33)
    panel('05 Sill | contoured inlet',region.difference(throat),skirt_map,paint,-1,5.3,1.9,7.8,1.6,ret=inside)
    # A planar diagonal grille just back from the turn-in.
    def gr(s,d):
        frac=(s-2890.)/94.
        tt=(d-118.)/276
        h=236+171*tt
        x=2874+frac*95+(tt-.5)*94
        y=807+frac*132-21*tt
        return v3(x+15,y-7,h)
    p=boxr(2887,118,2991,394,15)
    panel('05 Sill | duct shadow',p.buffer(2.66),gr,void,-1,7.1,delta=-4.)
    frame('05 Sill | duct gasket',p.buffer(-3.),gr,3.,black,-1,-.15)
    screen('05 Sill | mesh',p.buffer(-4.),gr,7.5,.68,grill,0.,stagger=.55,diag=.48,sgn=-1,step=24.)
    a=patchline(throat,5)
    u,v=a.T
    r=(v-155.+(u-2890)*.52)/(219.+(u-2890)*.99)
    source=skirt_map(u,v)
    target=gr(u,118+276*sat(r))
    grid('05 Sill | throat',[source-[0,.2,0],interp(source,target,.09),interp(source,target,.74),target],black,1,xcyc=True)
    panel('05 Sill | throat shadow',throat.buffer(7.8).difference(throat.buffer(-4.)),skirt_map,black,-1,5.8,delta=-3.)

head,lid=make_shell()
canopy()
sidelamp=front_valance()
splitters()
tail()


"""Exterior undertray, lower returns, and access hardware."""
def lower_body():
    from shapely.geometry import LineString
    under=mat('Undertray | basalt',(.019,.020,.024),.34,.538,spec=.26)
    belly=mat('Undertray | polymer',(.011,.012,.0145),.135,.564,spec=.215)
    def bottom(x,y):
        return v3(x,y,149.2+3.2*(y/931.)**4+18.*soft(3680,4200,x)+5*soft(291,38,x))
    # Fold the front apron underneath, ending at the front arch.
    edge=join(bz([[62,0],[64,181],[66,305],[72,380]],18)[:-1],
              bz([[72,380],[87,746],[90,790],[147,827]],17)[:-1],
              bz([[147,827],[280,908],[403,927],[701,933]],28))
    # The flat floor is locally relieved at the two inboard wheel-well planes.
    def shape(q,r=7.5):
        return full(Polygon(q)).buffer(-r,join_style=2).buffer(r,quad_segs=7)
    pg=shape(join(edge,[[705,660],[701,646],[1371,646],[1371,0]]))
    main=shape([[1374,0],[1374,646],[1432,646],[1437,838],[3334,843],[3336,630],[3385,630],[3385,0]])
    aft=shape([[3388,0],[3388,629],[4099,629],[4104,926],[4267,892],[4326,817],[4361,409],[4363,228],[4234,142],[4228,0]])
    for tag,p in [('front shield',pg),('flat floor',main),('rear shield',aft)]:
        panel('24 Undertray | '+tag,p,bottom,under,-1,37.,3.2,12.4,mirror=False,ret=belly)
        panel('24 Undertray | '+tag+' backing',p.buffer(-1.1),bottom,belly,1,38.,delta=12.1,mirror=False)
    for s in [1372.5,3386.5]:
        tt=line(-636,636,44)
        grid('24 Undertray | splice',[bottom(s+x,tt)+[0,0,5.] for x in [-5.6,5.6]],belly,-1,mirror=False)
    # Four swept flanges keep the wheelhouse liners seated at the undertray.
    for i,(x,z,rx,rz,y,w) in enumerate(AX):
        for side in (-1,1):
            y0=y-w/2.-32.
            y1=927 if i==0 else 967
            t=line(0.,1.,30)
            u=x+rx*side
            q=v3(u,y0-11.+(y1-y0+11.)*t,bottom(u,interp(y0,y1,t))[:,2]+3.1)
            p=q.copy();p[:,2]=164.+(33 if i and side==1 else 0.)
            grid('24 Undertray | wheelhouse flange',[p+[side*8.,0,3.],p-[side*2.,0,0],q-[side*2.,0,0],q+[side*26.,0,0]],belly,1)
    # Sweep under the rear skirt. Keep the twin centre exhaust outlets open.
    tt=line(222,1291,161)
    pg=rearshape()
    from shapely.geometry import LineString
    h=np.array([pg.intersection(LineString([[t,130],[t,347]])).bounds[1] for t in tt])
    q=bumper(tt,h)
    end=q.copy();end[:,0]-=104.-91*soft(915,1285,tt);end[:,1]-=12+80*soft(810,1237,tt)
    end[:,2]=bottom(*end[:,:2].T)[:,2]+2.5
    skin=[]
    for a in (0,.04,.11,.23,.6,.9,1):
        p=interp(q,end,a)
        p[:,2]+=1.2-5.7*(1-(2*a-1)**2)
        skin.append(p)
    grid('24 Undertray | skirt return',skin,inside,-1)
    # The rear edge turns up into the flare of the exhaust cutout.
    q=end
    t=soft(760,1120,tt)
    s=np.stack([1.-t,t,np.zeros_like(t)],1)
    # Continuous black return, ending in the horizontal underside.
    p=q-s*12.5
    p[:,2]=bottom(*p[:,:2].T)[:,2]
    grid('24 Undertray | aft lip',[q+[0,0,3.],q+[0,0,.75],q-s*2.5-[0,0,2.5],p-[0,0,2.1],p-s*37.],belly,-1)
    # Thin longitudinal channels and inset service covers are visible from below.
    for y in (451.,635.,753.):
        pp=boxr(1523,y-18,3263,y+18,16.)
        panel('24 Undertray | pressed rib',pp,bottom,belly,-1,25.,3.1,6.,delta=4.15)
    for x,w,d in [(455.,206.,172.),(1708.,146.,116.),(3060.,293.,194.),(3804.,241.,146.)]:
        p=boxr(x-w,-d,x+w,d,17.5)
        panel('24 Undertray | service cover',p,bottom,belly,-1,24.,2.55,5.1,delta=3.28,mirror=False)
        frame('24 Undertray | dust seal',p.buffer(1.9),bottom,1.7,black,-1,.11,13.,mirror=False)
    for y,xs in [(829.,(437.,610.,1560.,2050.,2540.,3175.,4157.)),(613.,(841.,1261.,3535.,3910.))]:
        for x in xs:
            point=bottom(x,y)
            peg('24 Undertray | fastener',point+[0,0,-1.],[1,0,0],[0,-1,0],7.05,3.2,graphite,8)
lower_body()



"""Optical units and coachwork repeaters. Lens patterns are physical microrelief."""
ruby=mat('Lamp | garnet reflector',(.57,.00034,.0037),.58,.173,.21,.064,emit=((.9,.0005,.003),.103))
honey=mat('Lamp | amber reflector',(.812,.166,.00095),.63,.166,.23,.063,emit=((.86,.184,.006),.082))
rededge=mat('Lamp | ruby edge',(.20,.0007,.003),.21,.175,.45,.06)
amberedge=mat('Lamp | deep amber',(.52,.077,.003),.36,.162,.37,.07)
hotred=mat('Lamp | scarlet prisms',(.91,.0018,.012),.27,.15,.38,.06,emit=((.83,.004,.011),.145))
hotamber=mat('Lamp | orange prisms',(.986,.274,.006),.26,.215,.33,.071,emit=((.97,.31,.017),.135))
reflect=mat('Optics | vacuum silver',(.85,.878,.902),.67,.146,.215,.057,emit=((.827,.868,.895),.276))
lensrim=mat('Optics | smoke edge',(.076,.085,.0985),.55,.216,.24,.069)
flute=mat('Optics | edge glint',(.752,.781,.813),.44,.14,.22,.054,alpha=.389,emit=((.86,.892,.925),.17))
fresnel=mat('Optics | prismatic flute',(.618,.643,.688),.45,.151,.41,.05,alpha=.465,emit=((.86,.892,.925),.12))
filament=mat('Optics | quartz cap',(.52,.536,.55),.61,.168,.24,.08,emit=((.83,.87,.89),.11))
facet_hi=mat('Optics | silver facet',(.929,.975,.997),.58,.154,.25,.095,emit=((.89,.92,.94),.919))
facet_lo=mat('Optics | shadow facet',(.287,.303,.313),.855,.177,.275,.068,emit=((.68,.714,.76),.068))
def face3(fn,d):
    return lambda u,v:fn(u,v,u*0.+d)
def radial(label,fn,profile,m,sgn=1,n=88,smooth=True):
    # At increasing profile radius, desired face normal corresponds to +du dv.
    r,h=arr(profile).T
    a=np.arange(n)*2*pi/n
    v=fn(cos(a)[None,:]*r[:,None],sin(a)[None,:]*r[:,None],np.broadcast_to(h[:,None],(len(r),n)))
    return grid(label,v,m,-sgn,xcyc=True,smooth=smooth)
def roll(label,fn,r,h,w,m,sgn=1,n=84,seg=8):
    t=line(0,2*pi,seg+1)
    return radial(label,fn,v3(r+w*cos(t),h+w*sin(t)),m,-1,n)
def roundface(label,fn,r,h,m,sgn=1,n=86):
    t=np.arange(n)*2*pi/n
    p=fn(np.r_[0,r*cos(t)],np.r_[0,r*sin(t)],np.full(n+1,h))
    i=np.arange(n)
    f=np.c_[i*0,i+1,(i+1)%n+1]
    return make(label,p,f if sgn>0 else f[:,::-1],m)
def fresnel_cells(label,fn,rings,m,sgn=1,stretch=1.):
    # Rings of shallow radial catadioptric cups, staggered half a pitch.
    xx=[];yy=[];zz=[];fs=[];k=0
    for i,(r1,r2,n,h,ht) in enumerate(rings):
        n=int(n)
        angles=np.arange(n)[:,None]*2*pi/n
        if i%2:angles+=pi/n
        c=arr([.01,.99,.99,.01,.5])
        rr=arr([r1,r1,r2,r2,(r1+r2)*.5])
        q=angles+2*pi/n*c
        xx.append(rr*cos(q)*stretch);yy.append(rr*sin(q))
        zz.append(np.broadcast_to(arr([h,h,h,h,h-ht]),(n,5)))
        f=arr([[1,0,4],[2,1,4],[3,2,4],[0,3,4]]).astype(int)
        fs.append((f+np.arange(n)[:,None,None]*5+k).reshape(-1,3));k+=n*5
    pts=fn(np.vstack(xx).ravel(),np.vstack(yy).ravel(),np.vstack(zz).ravel())
    f=np.vstack(fs)
    obs=make(label,pts,f if sgn>0 else f[:,::-1],m,smooth=False)
    if m in [ruby,honey]:
        for obj in obs:
            obj.data.materials.append(hotred if m==ruby else hotamber)
            obj.data.materials.append(rededge if m==ruby else amberedge)
            ids=np.arange(len(f))//4
            a=np.arange(len(f))%4
            row=np.where(ids%9<4,0,2)
            obj.data.polygons.foreach_set('material_index',np.where(a==row,1,np.where(a==(row+2)%4,2,0)).astype(np.int32))
    return obs
def rear_units():
    for y,name,main,rim,lit in [(680,'stop',ruby,rededge,hotred),(850,'turn',honey,amberedge,hotamber)]:
        lab='16 Tail lamp | '+name+' '
        def fn(u,v,d):
            p=rump(y+u,120.+v)
            return p+v3(d,d*0.,d*0.)
        # Dark pressed socket. Recessed retaining rings surround the flush glass.
        radial(lab+'socket',fn,[(.1,-23),(75,-23),(80,-19),(82.7,-8),(83.7,-4),(81.8,-1.6),(78.4,-1.),(75.5,-2.)],black,n=96)
        roll(lab+'weatherstrip',fn,79.6,-1.85,2.55,shadow,n=104)
        radial(lab+'bezel',fn,[(74.2,-10),(74.2,-2),(74.9,-1),(75.7,-.7),(76.5,-1.9),(76.1,-9)],rim,n=112)
        roll(lab+'polished edge',fn,73.3,-.18,1.24,lit,n=108)
        roll(lab+'circlip',fn,76.8,-2.33,.61,graphite,n=108)
        roundface(lab+'reflector base',fn,74.55,-9,rim,n=108)
        # Clear cap over a stepped radial moulding.
        rings=[]
        for i,(a,b,n) in enumerate([(3.,6.5,10),(6.6,10.1,16),(10.25,14,22),(14.12,18.4,28),(18.55,22,32),(22.2,25.1,40),
                                (29.6,35.1,37),(35.25,40.6,41),(40.7,46.1,48),(46.3,51.6,53),
                                (51.82,57.3,59),(57.4,63.,66),(63.2,68.05,72),(68.1,72.6,80)]):
            rings.append((a,b,n,2.9-.00081*b*b,1.55 if i<6 else 2.28))
        fresnel_cells(lab+'radial prisms',fn,rings,main)
        for r,h,w,m in [(2.,2.6,1.64,lit),(7,2.3,.65,rim),(12,2.55,.44,lit),
                (25.45,2.3,1.1,lit),(27.9,1.45,1.42,rim),(29.8,2.25,.85,lit),(40.7,1.65,.39,lit),(52,.99,.43,lit),(67.9,-.62,.66,main),(71.9,-.27,.86,lit)]:
            roll(lab+'ring',fn,r,h,w,m,n=90,seg=6)
        radial(lab+'lens',fn,[(.1,8.6),(12,8.3),(27,7.8),(45,6.4),(62,4.4),(69,3.1),(72,1.9),(73.2,.66),(74.6,-1.7)],cover,n=116)
        roundface(lab+'core',fn,2.43,4.1,lit)
def roundprojector(name,fn,r,sgn=-1,small=False):
    # Silver lining, reflector bowl, lens carrier, clear glass and Fresnel rings.
    def scaled(u,v,d):return fn(u*r,v*r,d*r)
    radial(name+' bucket',scaled,[(.02,-.61),(.75,-.56),(.92,-.46),(1.05,-.38),(1.075,-.16),(1.067,-.02),(1.02,.002),(.93,-.016)],black,sgn,n=80)
    roll(name+' thin ring',scaled,1.,.0,.027,graphite,n=74)
    radial(name+' head ring',scaled,[(.739,-.12),(.762,-.05),(.825,.019),(.86,.029),(.91,.023),(.934,.009),(.945,-.105)],graphite,sgn)
    roll(name+' inner ring',scaled,.815,.019,.023,chrome,n=76)
    roll(name+' chrome ring',scaled,.87,.017,.012,reflect,n=76)
    # Cut and polished parabolic reflector. Each sector sits at a slightly
    # different angle to the optical axis.
    n=128
    rr=np.array([.03,.182,.238,.34,.465,.626,.724,.77])[:,None]
    dd=np.array([-.438,-.425,-.416,-.379,-.328,-.218,-.095,-.02])[:,None]
    a=np.arange(n)[None,:]*2*pi/n
    dep=dd+.0058*np.cos(32*a)*rr
    out=grid(name+' bowl',scaled(rr*cos(a),rr*sin(a),dep),reflect,-sgn,xcyc=True)
    ang=a+.5*pi/n
    k=np.abs(sin(ang))+.05*cos(32*a)+.025*cos(13*a)+.068*cos(a)
    mask=np.where(k>.715,1,np.where(k<.361,2,0))+np.zeros_like(rr[1:])
    for obj in out:
        obj.data.materials.append(facet_hi);obj.data.materials.append(facet_lo)
        obj.data.polygons.foreach_set('material_index',mask.astype(np.int32).ravel())
    for i,(a,b,d) in enumerate([(.477,.505,-.283),(.58,.607,-.23),(.674,.704,-.12),(.739,.762,-.045)]):
        radial(name+' reflective step',scaled,[(a,d),(b,d+.036)],facet_hi if i%2==1 else facet_lo,sgn,n=78)
    radial(name+' projector',scaled,[(.02,-.133),(.125,-.136),(.196,-.146),(.29,-.18),(.357,-.235),(.39,-.38)],lensrim,sgn)
    roundface(name+' bulb',scaled,.16,-.126,filament,sgn)
    roll(name+' iris lip',scaled,.186,-.138,.0132,chrome,n=68)
    roll(name+' iris seal',scaled,.268,-.16,.0117,lensrim,n=68)
    for index,(lo,hi,dz,rr) in enumerate([(.26,1.37,-.253,.556),(1.49,2.47,-.242,.559),(3.93,5.73,-.189,.634),(.84,2.28,-.052,.713)]):
        a=line(lo,hi,32)
        v=[]
        for q in line(-1,1,8):
            rho=rr+(.036 if index!=3 else .022)*q*(.04+.96*sin(pi*(a-lo)/(hi-lo)))
            v.append(scaled(rho*cos(a),rho*sin(a),(rho-rr)*1.26+dz))
        grid(name+' lens catch',v,facet_hi,-1)
    for t in [.258,.369,.62,.744,.799]:
        roll(name+' optic',scaled,t,.015-.078*(t/.77)**2,.0095 if t!=.369 else .022,flute if t<.7 else reflect,n=56,seg=6)
    # Clear curved glass; thin molded ribs catch narrow highlights.
    radial(name+' crystal',scaled,[(.01,.172),(.18,.165),(.312,.151),(.48,.118),(.665,.075),(.756,.045),(.81,.004)],crystal,sgn,n=88)
    ellipse_pg=ellipse(0,0,.795,.795)
    ribs(name+' refraction',face3(scaled,0),ellipse_pg,.108 if small else .087,.0077*r,flute,sgn=sgn,arc=lambda u,v:(.154-.195*(u*u+v*v))*r,step=.065,horiz=False)
def ribs(name,fn,pg,pitch,width,m,sgn=1,arc=None,step=10,horiz=False,delta=0,shape=5):
    x0,y0,x1,y1=pg.bounds
    x,y=(y0,y1) if horiz else (x0,x1)
    coords=[]
    for at in np.arange(x+.5*pitch,y,pitch):
        ls=LineString([(x0-1,at),(x1+1,at)]) if horiz else LineString([(at,y0-1),(at,y1+1)])
        for g in shapely.get_parts(pg.intersection(ls)):
            if g.is_empty or g.length<1.e-3:continue
            q=arr(g.coords)
            coords.append(line(q[0],q[-1],max(2,int(g.length/step)+1)))
    if not coords:return
    p=np.vstack(coords);u,v=p.T
    a=fn(u,v)
    nn=normfn(fn,u,v,sgn)
    if arc:a+=nn*arc(u,v)[:,None]
    a+=nn*delta
    vv=[];ff=[];k=0
    for co in coords:
        j=len(co)
        vv.append(sweep(a[k:k+j],width,shape,up=nn[k:k+j]).reshape(-1,3))
        ff.append(gridfaces(j,shape,True)+k*shape)
        k+=j
    make(name,np.vstack(vv),np.vstack(ff),m)
def front_fogs():
    def fog(u,v,d):return v3(126+.157*u-.137*v-d,735+u,225.5+v)
    roundprojector('17 Driving lamp |',fog,43.,-1,True)
    # Side repeater with stamped ferrule and concentric amber optic.
    s0=639.;z0=527.
    def repeater(u,v,d):
        s=s0+u;z=z0+v
        p=atside(s,z)
        p[...,1]+=d
        return p
    radial('17 Repeater | seal',repeater,[(.1,.39),(16,.42),(18.9,.42),(19.5,.02),(18.8,-2)],black,-1,n=56)
    roll('17 Repeater | chrome',repeater,16.4,1.66,1.65,bright,n=54)
    roundface('17 Repeater | backing',repeater,15.2,1.8,amberedge,-1,n=50)
    fresnel_cells('17 Repeater | facets',repeater,[(1.3,4.,9,4.32,1.1),(4.1,7.,12,4.2,1.2),(7.13,10.2,18,3.89,1.05),(10.3,14.8,25,3.4,1.06)],hotamber,-1)
    radial('17 Repeater | dome',repeater,[(.1,6.25),(4,6.1),(9,5.42),(13.5,4.1),(15.,3.2),(15.2,1.3)],cover,-1,n=58)
def runninglamps():
    pg=cornerlight().buffer(-3.4)
    def marker(t,h):return nosefn(t,h)+[8.6,0.,-.94]
    panel('18 Marker | surround',pg.buffer(4.35),marker,black,-1,6.,2.1,8.)
    frame('18 Marker | sealed edge',pg,marker,2.7,black,-1,1.)
    area=pg.buffer(-3.25)
    def flasher(t,h):
        d=1.77+.865*cos((h-404.)*.146)+.136*cos(t*.113)
        return marker(t,h)+v3(d,0.,0.)
    panel('18 Marker | parabolic back',area,flasher,reflect,-1,2.45,1.1,2.,delta=1.)
    for i in range(3):
        z=387.35+i*15.96
        band=area.intersection(box(391,z,794,z+1.65))
        panel('18 Marker | ribbed silver band',band,flasher,facet_hi,-1,3.2,delta=1.78)
    def bulb(u,v,d):return marker(706.+u,405.+v)+(v3(-d,d*0.,d*.43))
    radial('18 Marker | amber bulb',bulb,[(.05,4.95),(5.,4.5),(10.,3.7),(13.,2.5),(15.,1.8),(15.9,.63)],hotamber,-1,n=44)
    fresnel_cells('18 Marker | amber capsule',bulb,[(1.,4.,8,5.68,.95),(4.1,7.6,15,5.3,1.15),(7.7,11.2,21,4.3,1.2),(11.3,15.,27,3.35,1.3)],honey,-1)
    roll('18 Marker | bulb rim',bulb,14.5,3.05,.75,amberedge,n=42,seg=5)
    for i,uu in enumerate((453.,516.,661.)):
        q=line(384.6,426.7,12)
        ribbon('18 Marker | partition',v3(uu+(q-404)*.2,q),marker,1.45,satin,-1,1.6)
    frame('18 Marker | retainer',area,marker,1.15,chrome,-1,1.9)
    ribs('18 Marker | vertical prisms',marker,area,4.41,.55,fresnel,-1,delta=3.57)
    ribs('18 Marker | diffuser',marker,area,4.76,.57,flute,-1,horiz=True,delta=3.58)
    panel('18 Marker | clear lens',pg,nosefn,cover,-1,7.,delta=-1.43)
def beamface(y,z,d):return v3(316.+.873*(z-467)+.049*(y-604.)-d,y,z)
def beam(u,v):return beamface(u,v,u*0.)
def rect_reflector():
    # Lamellar polished high beam behind the upper portion of the raked cover.
    y=542.;z=524.
    def fn(u,v,d):return beamface(y+u,z+v,d)
    xx=103.;hh=52.
    aperture=boxr(-xx,-hh,xx,hh,12.)
    def fn0(u,v):return fn(u,v,2.)

    # Non-circular compound reflector. A scalloped parabolic section catches
    # distinct bright and dark bands in each aluminised facet.
    def bowl(u,v):
        U,V=u/xx,v/hh
        # The inner bowl is a double paraboloid interrupted by stepped
        # vertical facets which turn the beam to the sides.
        f=(u+100.)/20.
        facets=.5*(1.-cos(2*pi*f))
        sag=-34.+20.3*U*U+15.4*V*V+facets*(1.1+.35*V*V)
        sag+=.52*cos(3*pi*V)*(.28+.72*U*U)+2.85*U*V
        return fn(u,v,sag+2.35)
    # Bright upper and lower lobes meet a dark horizontal equator.
    uv,f,e=triangulate(aperture,1.85)
    u,v=uv.T
    p=bowl(u,v)
    q=uv[f].mean(axis=1)
    a,b=q.T
    # Actual normal directions of these individual facets govern the
    # bright top/bottom lobes and the darker central portion of the reflector.
    nn=normfn(bowl,u,v,-1)
    normals=nn[f].mean(axis=1)
    vy=normals[:,1]/np.maximum(.001,-normals[:,0])-.049
    vz=normals[:,2]/np.maximum(.001,-normals[:,0])-.873
    fx=a/xx;fy=b/hh
    k=np.abs(vz+.067*vy)+.123*np.abs(vy)+.049*fx
    group=np.where(((k>.307)&(k<.476)) | ((k>.536)&(k<.596)&(np.abs(fx)>.34)),1,np.where((k<.179)|(np.abs(vy)>.486),2,0))
    group=np.where((np.abs(fy)>.934)|(np.abs(fx)>.968),2,group)
    objs=make('19 Headlight | reflector',p,f[:,::-1],reflect,nn)
    for obj in objs:
        obj.data.materials.append(facet_hi);obj.data.materials.append(facet_lo)
        obj.data.polygons.foreach_set('material_index',group.astype(np.int32))
    wall('19 Headlight | parabolic returns',aperture,bowl,fn0,chrome,4.2,sgn=-1)
    # The throat of the bulb shield is surrounded by a polished ferrule.
    radial('19 Headlight | bulb barrel',fn,[(15.2,-28.5),(18.2,-16.5),(17.6,-9.15),(15.8,-7.1),(14.6,-8.)],reflect,-1,n=66)
    frame('19 Headlight | pressed rim',aperture,fn0,3.5,graphite,-1,.5,4.)
    frame('19 Headlight | mirrored rim',aperture.buffer(-3.1),fn0,1.26,bright,-1,1.2,4.)
    for i,(a,r,h,d) in enumerate([(16,17.9,-13.,-16.),(12,14.5,-6.,-10.),(4,11.,-.8,-7.)]):
        radial('19 Headlight | bulb cap',fn,[(.03,h),(a,h),(r,d)],filament if i==2 else lensrim,-1,n=50)
    for r,d in ((7.15,-.67),(10.15,-1.07),(13.55,-3.36)):
        roll('19 Headlight | quartz rim',fn,r,d,.89,chrome,n=46)
    roll('19 Headlight | bulb skirt',fn,17.95,-11,1.2,chrome,n=62)
    def grooved(u,v):
        f=10.+6.8*(1.-(v/hh)**2)*(1.-(u/xx)**2)
        return fn(u+4.8*(v/hh)*(1.+.48*u/xx),v,f)
    ribs('19 Headlight | fluted glass',grooved,aperture.buffer(-5.),4.85,.765,flute,-1,delta=.27,step=5)
    ribs('19 Headlight | centre prisms',grooved,boxr(-12.,-46.5,12.,46.5,4.7),3.5,.44,fresnel,-1,horiz=True,delta=.14,step=4)
    ribs('19 Headlight | shoulder flutes',grooved,boxr(63.,-43.,96.,43.,8.3),6.2,.58,fresnel,-1,horiz=True,delta=.14,step=5)
    panel('19 Headlight | reflector pane',aperture.buffer(-2),fn0,crystal,-1,8,delta=2.9)
def mainlights():
    pg=head.buffer(-14.,join_style=2).buffer(11.9,quad_segs=9)
    lens=pg.buffer(-5.2)
    def tray(s,v):
        a=bodyfn(s,v)
        a[...,1]+=13.75*soft(722,810,v)
        a[...,2]=443.6+(s-132.)*.019
        return a
    def rim(s,v):
        p=bodyfn(s,v);p[...,2]-=6.
        return p
    # The full inclined carbon pocket wraps down to a stepped tray.
    panel('19 Headlight | lower tray',pg.buffer(3),tray,carbon,1,9.,delta=-3.,uvfn=lambda s,y:weave(v3(s,y),17.))
    uv=patchline(pg,6.1);p=bodyfn(*uv.T);q=tray(*uv.T)
    uvw=weave(v3(np.r_[0,np.cumsum(l2(np.diff(p,axis=0)))],uv[:,0]*0),18.6)
    g=np.stack([p-[0,0,2.2],p-[0,0,6.9],q+[0.,0.,.95],q-[0.,0.,4.6]])
    tex=uvw[None,:,:]+(g-p[None,:,:])[...,2:3]*[0,1/18.6]
    grid('19 Headlight | carbon returns',g,carbon,1,uv=tex,xcyc=True)
    panel('19 Headlight | carbon escutcheon',pg.buffer(1.35).difference(pg.buffer(-14.)),bodyfn,carbon,1,5.,1.6,4.,delta=-2.6)
    frame('19 Headlight | gasket',pg.buffer(2.1),bodyfn,3.4,shadow,1,-3.8)
    frame('19 Headlight | perimeter',lens,bodyfn,1.6,lensrim,1,-.92)
    frame('19 Headlight | glass rim',lens.buffer(-3),bodyfn,.88,flute,1,-.23)
    # Tilting the lamp carriers keeps the standing projector under the bonnet.
    housing=corner([[432,451],[764,451],[762,570],[445,582]],16.)
    housing=housing.difference(boxr(438,471,646,577,13.)).difference(ellipse(697.,524.,48.,48.))
    panel('19 Headlight | anthracite carrier',housing,beam,black,-1,8.1,1.85,5.,delta=-8.)
    rect_reflector()
    def projector(u,v,d):return v3(377.+.492*v+.057*u-d,697.+u,524.+v)
    roundprojector('19 Headlight | dipped',projector,46.55,-1)
    # Soft refractive strakes in the lens, deliberately spaced more tightly than
    # the high-beam flutes, and a stepped clear retaining bead.
    if not LITE:ribs('19 Headlight | outer glass strakes',bodyfn,lens.buffer(-7),5.85,.252,flute,1,step=16,horiz=True,delta=-.67)
    panel('19 Headlight | clear lens',lens,bodyfn,cover,1,8.1,delta=.14)
def optics():
    rear_units()
    front_fogs()
    runninglamps()
    mainlights()

optics()


"""Mirrors and articulated wiper arms."""
def podcontour():
    return path([[-96,-40],[-100,-15],[-98,21],[-92,43],[-78,53],[-46,56],[10,57],[55,55],[82,50],[97,42],
        [104,27],[107,3],[105,-23],[99,-35],[84,-43],[52,-49],[10,-55],[-35,-57],[-70,-55],[-88,-50]],116,True)
def podcoord(u,v,depth):
    return v3(1640.+.249*u+.047*v+depth,1034.+u,795.+v+.036*u)
def mirror_reflector(u,v):
    return podcoord(u,v,-6.15-2.65*(u/99)**2-1.41*(v/55)**2)
def mirrorbody():
    contour=podcontour()
    # Return around the edge of the silvered glass, from inside a rubber lip
    # into the tapered aerodynamic pod. A slight downward set carries the arms.
    profile=arr([
        [-17,.871,.782,1.,0.],[-7,.876,.793,1.,0.],[0,.907,.84,.75,0.],
        [2.6,.927,.876,.6,.12],[3.1,.948,.923,.5,.15],[1.1,.98,.965,.25,.18],[-3.,.998,.991,0.,0.],
        [-10.,1.,1.,0.,0.],[-25.,.993,.997,-.42,-.4],[-51.,.95,.961,-4.4,-1.6],[-79.,.85,.851,-14.,-4.8],
        [-101.,.705,.681,-26.,-9.3],[-120.,.513,.467,-39.,-13.6],[-132.,.302,.254,-51.,-16.4],
        [-138.3,.116,.102,-58.25,-18.8],[-139.75,.037,.032,-60.4,-19.05],[-140.,.001,.001,-61.5,-19.2]])
    # Keep spline station spacing close to length of the highlight curve.
    key=np.r_[0,np.cumsum(l2(np.diff(profile*arr([1,101,57,1,1]),axis=0)))]
    samples=CubicSpline(key,profile,bc_type='natural')(line(0,key[-1],87))
    d,sy,sz,dy,dz=samples.T;u,v=contour.T
    p=podcoord(u*sy[:,None]+dy[:,None],v*sz[:,None]+dz[:,None],d[:,None])
    grid('20 Mirror | streamlined pod',p,paint,-1,xcyc=True)
    pg=Polygon(contour*[.886,.832]+[1,0])
    panel('20 Mirror | inset backing',pg,podcoord_flat,black,1,6.,1.45,5.,delta=-17.)
    panel('20 Mirror | silvered glass',pg.buffer(-1.6),mirror_reflector,mirror,1,5.,.86,2.2)
    frame('20 Mirror | glass lip',pg,mirror_reflector,2.55,seal,1,.41,3.5)
    frame('20 Mirror | bright bevel',pg.buffer(-2.6),mirror_reflector,.69,graphite,1,.15,4.)
    q=podcoord(u*.911+.85,v*.847,-1.2)
    tube('20 Mirror | rolled edge',q,1.52,black,closed=True,up=(1,-.24,0))
    # Black side gusset and a pair of unequal chord aluminium vanes.
    triangle=corner([[1343,704],[1566,673],[1604,803],[1557,799],[1400,725]],14)
    triangle=twindow().intersection(triangle.buffer(10.)).buffer(-7).buffer(4.)
    panel('20 Mirror | triangular carrier',triangle,sidewindow,satin,-1,5.5,2.75,9.,delta=3.)
    frame('20 Mirror | door gasket',triangle,sidewindow,3.7,black,-1,1.8)
    # A separate pressure pad wraps the ledge at the base of each mirror.
    base=corner([[1384,731],[1420,743],[1496,743],[1556,715],[1595,683],[1522,666],[1435,688]],13.)
    def baseplane(s,z):
        b=sill(s)
        return v3(s,b[...,1]+5.-.59*(z-b[...,2]),z)
    panel('20 Mirror | plinth',base,baseplane,black,-1,6.,5.,16.,delta=6.5)
    for yy,flute,name in [
        ([[1415,831,720,34,12],[1415,849,721,37,13],[1422,883,728,39,13],[1440,925,736,42,14.6],
          [1465,971,747,46,16.6],[1490,1000,757,52,18.5],[1533,1027,772,47,21]],.17,'upper blade'),
        ([[1497,849,690,33,10.8],[1496,863,692,37,11.8],[1503,888,699,42,11.7],[1522,919,711,44,12.7],
          [1535,954,730,42,16],[1552,975,742,35,21.5],[1568,1003,760,28,24]],.14,'lower blade')]:
        pos=arr(yy)
        t=np.r_[0,np.cumsum(l2(np.diff(pos[:,:3],axis=0)))]
        sweepdata=CubicSpline(t,pos,bc_type='natural')(line(0,t[-1],54))
        ang=np.arange(32)*2*pi/32
        axis=sweepdata[:,:3];w=sweepdata[:,3];h=sweepdata[:,4]
        tang=unit(np.gradient(axis,axis=0))
        chord=unit(cross(tang,[0,0,1]))
        high=unit(cross(chord,tang))
        v=axis[:,None,:]+(w[:,None]*cos(ang))[...,None]*chord[:,None,:]
        v+=(h[:,None]*sin(ang)*(1+flute*cos(ang)))[...,None]*high[:,None,:]
        grid('20 Mirror | '+name,v,paint,-1,xcyc=True)
        tube('20 Mirror | pivot bead',v[6],1.45,graphite,up=tang[6],closed=True)
def podcoord_flat(u,v):return podcoord(u,v,u*0.)
def wiper_uv(u,y,h):
    p=windfn(u,y)
    return p+normfn(windfn,u,y,1)*arr(h)[...,None]
def swept_bar(label,pts,axis,width,height,m):
    # Small rolled stamped channels with rounded edges and closed endcaps.
    v=arr(pts);t=unit(np.gradient(v,axis=0));up=unit(axis);right=unit(cross(t,up));up=unit(cross(right,t))
    a=np.arange(16)*pi/8
    corners=lambda a:np.sign(a)*av(a)**.5
    w=np.broadcast_to(width,(len(v),))*.5
    h=np.broadcast_to(height,(len(v),))*.5
    profile=(w[:,None]*corners(cos(a)))[...,None]*right[:,None,:]+(h[:,None]*corners(sin(a)))[...,None]*up[:,None,:]
    rings=v[:,None,:]+profile
    rings=join((v[:1,None,:]-t[:1,None,:]*.3+profile[:1]*.001),(v[:1,None,:]-t[:1,None,:]*.3+profile[:1]*.81),
           rings,(v[-1:,None,:]+t[-1:,None,:]*.3+profile[-1:]*.81),(v[-1:,None,:]+t[-1:,None,:]*.3+profile[-1:]*.001))
    grid(label,rings,m,-1,xcyc=True,mirror=False)
def wipers():
    for j,(x0,x1,basey,huby,off) in enumerate([(-535.,71.,-491.,-235.,28.),(-52.,549.,95.,240.,52.)]):
        name='21 Wiper | '+('passenger' if j==0 else 'driver')
        Y=line(x0,x1,83)
        def glass(y):return 12.0+off+(.024 if j==0 else -.031)*(y-(x1+x0)*.5)-.000094*(y-.5*(x0+x1))**2
        xx=glass(Y)
        rr=wiper_uv(xx,Y,3.6);nn=normfn(windfn,xx,Y)
        swept_bar(name+' rubber',rr,nn,6.4,6.07,seal)
        strip=wiper_uv(xx,Y,7.63)
        swept_bar(name+' retainer',strip,nn,9.8,3.5,satin)
        q=1.-((Y-.5*(x0+x1))/(.5*(x1-x0)))**2
        rail=wiper_uv(xx+2.5,Y,9.+12.5*q)
        swept_bar(name+' blade',rail,nn,10.,5.4,black)
        for a in (3,17,27,42,58,68,79):
            pt=rail[a];nr=nn[a];t=unit(rail[a+1]-rail[a-1])
            wingbox(name+' claw',interp(pt,strip[a],.57),[11.4,12.1,l2(pt-strip[a])+3.3],t,cross(nr,t),satin,1.5,mirror=False)
        pivot=wiper_uv(6.,basey,6.4)
        normal=normfn(windfn,6.,basey)
        i=unit(cross([0,1,0],normal));k=unit(cross(normal,i))
        peg(name+' spindle',pivot,i,k,17.2,16,black,40,mirror=False,bevel=1.1)
        peg(name+' nut',pivot+10*normal,i,k,9.85,7.5,graphite,6,mirror=False,bevel=.73)
        peg(name+' insert',pivot+14*normal,i,k,5.5,2.7,satin,28,mirror=False,bevel=.38)
        g0=19.;g1=glass(huby)
        d=line(0,1,41)
        y=basey+(huby-basey)*d
        x=interp(g0,g1,d)+10*sin(pi*d)
        arm=wiper_uv(x,y,17.+12*smooth(0,.75,d))
        n=normfn(windfn,x,y)
        swept_bar(name+' forged arm',arm,n,16.-7*d,10.4-3.7*d,satin)
        swept_bar(name+' root',arm[:10],n[:10],23.,14.,black)
        latch=wiper_uv(g1,huby,25.1)
        lnormal=normfn(windfn,g1,huby)
        t=unit(windfn(g1,huby+1)-windfn(g1,huby-1))
        wingbox(name+' blade clip',latch,[45.,19.,14.4],t,cross(lnormal,t),black,3.9,mirror=False)
        wingbox(name+' latch',latch+7.55*lnormal,[22.,15.,3.7],t,cross(lnormal,t),satin,1.32,mirror=False)
        for q in (0,1):
            noz=windfn(5.,(-1)**q*284.)
            if j==0:wingbox('21 Wiper | washer jet',noz+[0.,0.,2.5],[12.,25.,9.],unit([1.,0.,.326]),[0.,1.,0.],black,3.55,mirror=False)

mirrorbody()
wipers()


"""Raised lettering and the diecast shield."""
def stroke(points):
    a=arr(points[0]);path1=[a[None,:]]
    for op in points[1:]:
        if len(op)==2:
            a=arr(op);path1.append(a[None,:])
        elif len(op)==6:
            seg=bz([a,op[:2],op[2:4],op[4:]],18)
            a=seg[-1]
            path1.append(seg[1:])
    return Polygon(join(*path1)).buffer(0)
def script():
    # Copperplate signature. Separate terminals keep the open counterforms.
    top=stroke([(28,19),(36,6,51,5,67,9),(80,11,88,11,94,7),(96,5,98,7,96,10),
                (90,17,75,17,62,14),(43,10,34,14,31,21),(29,26,34,30,39,26),
                (34,25,37,20,41,22),(47,25,39,31,34,30),(27,30,24,25,28,19)])
    j=stroke([(67,15),(61,15,57,19,53,25),(42,39,34,60,20,58.4),(11,58,11,48,17,50),
              (21,50,21,47,18,46),(12,44,6,49,8.1,55),(11,66,29,65,40,55),
              (49,48,58,26,67,15)])
    def loop(x):
        shape=stroke([(57,54),(56,46,68,32,80,33),(85,33,88,37,85,44),
                      (84,52,74,63,64,63),(59,63,55,60,57,54)])
        hole=stroke([(63.4,55),(64.2,48,74,36,80.8,36.5),(86,38,77,53,71,57),
                     (67,60,62.7,60.1,63.4,55)])
        raccord=stroke([(76.5,43),(76,40,79,39,80,41),(83,49,90,44,96,40),
                 (99,39,100,40,97,42),(90,48,77,53,76.5,43)])
        lead=stroke([(45,57),(46,56),(54,52,58,48,65,40),(67,45),(62,50,53,56,46,59),(44,59)])
        from shapely.affinity import translate
        return translate(shape.difference(hole).union(raccord).union(lead),x,0)
    rr=stroke([(89,62),(102,41),(105,36,102,39,95,44),(94,41),
               (103,35,115,28,111,38),(109,42),(115,36,120,32,122,33),
               (127,33,121,46,116,43),(114,42,116,39,117,38),
               (112,40,105,48,97,61),(96,63)])
    p=shapely.union_all([top,j,loop(0),rr,loop(66.5)])
    return p.buffer(.42).buffer(-.45).simplify(.099)
def modeltype():
    # Extended slanted capitals. Pen coordinates follow the face of the casting.
    f=stroke([(9,33),(19.7,6),(45,6),(43.,11),(24.4,11),(22.,17.5),(39.6,17.5),(37.6,22.2),(20.2,22.2),(16,33)])
    u=stroke([(50,6),(57,6),(49.4,25),(48.5,27.5,50,28.2,53,28.2),
              (59.,28.2),(62.8,28.2,64,27.1,65.5,23.7),(72.5,6),(79.5,6),(72.2,24.5),
              (69.8,30.6,66.5,33.4,59,33.4),(48.5,33.4),(41.7,33.4,39.4,30.2,42,23.8)])
    r=stroke([(71,33),(81.7,6),(100,6),(105.8,6,109,8.4,106.5,14.8),
              (104.6,20.,101.6,22.1,96.1,22.4),(101.6,33),(93.5,33),(88.9,22.7),
              (82.1,22.7),(78.,33)])
    r=r.difference(stroke([(84.1,17.9),(87,10.6),(97.4,10.6),(103.1,10.6,99.4,17.9,95.3,17.9)]))
    i=Polygon([(103.1,33),(113.8,6),(121,6),(110.35,33)])
    a=Polygon([(115,33),(137.5,6),(145.8,6),(147,33),(140.,33),(139.9,27),(127.4,27),(122.7,33)])
    a=a.difference(Polygon([(131.2,22.3),(139.6,12.),(139.85,22.3)]))
    g=stroke([(197.1,11),(184.4,11),(178.9,11,177.7,12.4,175.8,16.4),
               (187.2,16.4),(194.2,16.4,195.3,19.4,192.9,25),(190.6,30.6,187.1,33.4,179.3,33.4),
               (171.3,33.4),(164.5,33.4,162.9,29.9,165.2,24.2),(169.1,14.7),
               (171.5,8.6,175.8,6,183.7,6),(199.1,6)])
    g=g.difference(stroke([(174,20.5),(183.9,20.5),(189.9,20.5,185.1,28.7,180.7,28.7),
                          (174.8,28.7),(170.2,28.7,171.3,26.7,174,20.5)]))
    dot=Polygon([(193.,33),(195.6,26.9),(202.3,26.9),(199.8,33)])
    o=stroke([(219,33.4),(211.3,33.4),(204.3,33.4,202.7,30.2,205.3,23.9),(209.2,14.3),
              (211.9,7.8,215.9,5.9,222.9,5.9),(231.4,5.9),(238.4,5.9,240.3,9.1,237.7,15.2),
              (233.7,25.1),(231.3,31.4,227.4,33.4,219,33.4)])
    o=o.difference(stroke([(215.1,28.55),(221,28.55),(224.6,28.55,226.3,27.6,227.7,24.3),
                           (231.6,14.4),(232.6,11.7,231.6,10.7,228.3,10.7),(222.6,10.7),
                           (218.4,10.7,216.7,12.2,215.6,15.),(211.8,24.7),(210.6,27.6,211.7,28.55,215.1,28.55)]))
    return shapely.union_all([f,u,r,i,a,g,dot,o]).buffer(-.41,join_style=2).buffer(.43,quad_segs=4).simplify(.056)
def letters():
    toro=script()
    furia=modeltype()
    # Rear script on the left as seen from the rear. Both read left to right.
    def stamp(pg,x,y,k):return shapely.transform(pg,lambda uv:v3(x-uv[:,0]*k,y-uv[:,1]*k))
    for label,pg in [('Toro',stamp(toro,527.,115.,1.182)),('Furia 6.0',stamp(furia,-240.,80.,1.174))]:
        for k,letter in enumerate(domains(pg)):
            panel('22 '+label+' | backing %02d'%k,letter.buffer(.76),rump,black,1,3.,.32,1.5,delta=1.12,mirror=False)
            panel('22 '+label+' | casting %02d'%k,letter,rump,bright,1,2.54,.63,3.7,delta=4.42,mirror=False,ret=alloy)
    # Independent port and starboard text avoids mirrored lettering.
    for side in [1,-1]:
        def transform(xy):
            s=3190.+side*(xy[:,0]-123.)*1.104
            z=420.+.027*(s-3190)-(xy[:,1]-5)*1.115
            return v3(s,z)
        pg=shapely.transform(furia,transform)
        for i,letter in enumerate(domains(pg)):
            lab='22 Flank | Furia 6.0 '+('L' if side>0 else 'R')
            panel(lab+' foot %02d'%i,letter.buffer(.51),skirtface,shadow,-1,3.7,.31,1.1,delta=.81,mirror=False,side=side)
            panel(lab+' cast %02d'%i,letter,skirtface,bright,-1,3.,.5,2.85,delta=3.48,mirror=False,side=side,ret=alloy)
def crest():
    # Fit the enamel to the actual alpha silhouette of the supplied mark.
    import cv2 as cv
    src=Path(__file__).resolve().parents[3] / 'engine/page/brands/toro-badge.webp'
    data=cv.imread(str(src),cv.IMREAD_UNCHANGED)
    n=len(data)
    mask=cv.GaussianBlur(data[:,:,3],(5,5),1.1)
    roi=max(cv.findContours((mask>143).astype(np.uint8),cv.RETR_EXTERNAL,cv.CHAIN_APPROX_SIMPLE)[0],key=cv.contourArea)
    xy=roi.reshape(-1,2)
    sx=.313;sy=.305
    poly=Polygon((xy-n*.5)*arr([sx,sy])).buffer(.29).buffer(-.62).simplify(.145)
    # Use a lossless PNG stream for both the packed .blend and standard glTF.
    cache=ROOT/'Toro_crest.png'
    cv.imwrite(str(cache),data)
    im=bpy.data.images.load(str(cache));im.name='Toro | cast crest'
    im.pack()
    en=mat('Crest | gold and enamel',(.7,.382,.081),.32,.257,.36,.082)
    tex=texmap(en,im)
    bs(en).inputs['Emission Strength'].default_value=.192
    link(en,tex,'Color',bs(en),'Emission Color')
    # Fine embossing of the gold strokes. Apply the continuous relief to
    # the die itself, with the high frequencies captured as a tangent map.
    light=cv.cvtColor(data[:,:,:3],cv.COLOR_BGR2GRAY).astype(np.float32)/255.
    fine=cv.GaussianBlur(light,(9,9),1.12)-cv.GaussianBlur(light,(31,31),6.)
    gy,gx=np.gradient(fine[::-1])
    norm=unit(np.stack([-gx,-gy,np.ones_like(gx)*.818],axis=-1))*.5+.5
    heightmap=bpy.data.images.new('Toro | crest relief',width=n,height=n,alpha=False)
    heightmap.colorspace_settings.name='Non-Color'
    heightmap.pixels.foreach_set(np.dstack([norm,np.ones((n,n))]).astype(np.float32).ravel())
    heightmap.update();heightmap.pack()
    hn=nod(en,'ShaderNodeNormalMap',-263,-254)
    hn.inputs['Strength'].default_value=.75
    ht=nod(en,'ShaderNodeTexImage',-670,-188);ht.image=heightmap
    link(en,ht,'Color',hn,'Color');link(en,hn,0,bs(en),'Normal')
    def face(u,v):
        s=286.-v
        w=findv(s,av(u))*np.sign(u)
        return bodyfn(s,w)
    def signet(u,v):
        p=face(u,v)
        # Light die-struck relief of the bull and the inscription in gold.
        Y=(n*.5+v/sy).astype(np.float32)
        X=(n*.5+u/sx).astype(np.float32)
        h=cv.remap(relief,X.reshape(-1,1),Y.reshape(-1,1),cv.INTER_LINEAR).reshape(u.shape)
        return p+normfn(face,u,v)*(3.95+h+.8*(1-(u/66)**2))[...,None]
    relief=cv.GaussianBlur(cv.cvtColor(data[:,:,:3],cv.COLOR_BGR2GRAY).astype(np.float32),(27,27),5.15)*.0049
    panel('23 Bonnet crest | bedding',poly.buffer(2.),face,shadow,1,3.4,.68,1.95,delta=1.53,mirror=False)
    panel('23 Bonnet crest | brass',poly.buffer(1.23),face,gold,1,2.8,.8,3.65,delta=3.95,mirror=False)
    panel('23 Bonnet crest | Toro',poly,signet,en,1,1.08,.27,1.95,delta=0,mirror=False,
          uvfn=lambda u,v:v3(.5+u/(sx*n),.5-v/(sy*n)))
    frame('23 Bonnet crest | edge',poly,face,.68,gold,1,4.18,2.,mirror=False)

letters()
crest()


"""Final drawing marks, measured from the finished skin rather than control points."""
def vertices_of(me):
    a=np.empty(len(me.vertices)*3,np.float32)
    me.vertices.foreach_get('co',a)
    return a.reshape(-1,3)
def align_finished_skin():
    bpy.context.view_layer.update()
    def bounds():
        objs=[o for o in body.objects if not o.name.startswith('20 Mirror')]
        p=np.array([o.bound_box for o in objs])
        return p.min((0,1)),p.max((0,1))
    low,high=bounds()
    log('Measured body before dressing',np.round(low,6),np.round(high,6))
    assert np.all(np.abs(low-[-2.235,-1.02,.14])<[.003,.011,.002]),low
    assert np.all(np.abs(high-[2.235,1.02,1.105])<[.003,.011,.002]),high
    for obj in body.objects:
        me=obj.data
        p=vertices_of(me);x,y,z=p.T
        # Keep the two axle stations fixed. Dress the overhangs and the
        # pressed wheel lips only, using a quintic falloff into the master.
        x+=(2.235-high[0])*soft(2.,high[0],x)+(-2.235-low[0])*soft(-2.,low[0],x)
        if not obj.name.startswith('20 Mirror'):
            y+=np.sign(y)*(1.02-high[1])*soft(.899,high[1],av(y))
        z+=(.14-low[2])*soft(.178,low[2],z)+(1.105-high[2])*soft(1.01,high[2],z)
        me.vertices.foreach_set('co',p.ravel())
        me.update()
    bpy.context.view_layer.update()
    log('Finished body',bounds())
    scene['design']='Toro Furia 6.0'
    scene['dimensions_mm']=[4470.,2040.,1105.]
    scene['wheelbase_mm']=2650.
    scene['ground_clearance_mm']=140.
    scene['frame']='Metres. +X forward, +Y left, +Z up. X origin at the body midpoint. Z zero at road level.'
    scene['front_axle_left_m']=[1.165,.805,.311]
    scene['rear_axle_left_m']=[-1.485,.835,.329]
    scene['front_axle_right_m']=[1.165,-.805,.311]
    scene['rear_axle_right_m']=[-1.485,-.835,.329]
    body['body_width_m']=2.040
    body['length_m']=4.470
    body['roof_height_m']=1.105
    body['ground_clearance_m']=.140
    body['scope']='Outer panels, glazing, exterior trim, wheel housings and undertray. Cabin volume clear.'
align_finished_skin()

log('Geometry',len(body.objects),'objects',sum(len(o.data.polygons) for o in body.objects),'faces')


"""Save a portable exterior master. The studio is intentionally created later."""
import json,struct
def save_master():
    assert not LITE
    assert all(o.type=='MESH' and len(o.users_collection)==1 and o.users_collection[0]==body for o in scene.objects)
    bpy.ops.object.select_all(action='DESELECT')
    bpy.context.view_layer.objects.active=None
    scene.cursor.location=(0.,0.,0.)
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type!='VIEW_3D':continue
            space=area.spaces.active
            space.region_3d.view_perspective='PERSP'
            space.region_3d.view_location=Vector((0.,0.,.59))
            space.region_3d.view_distance=6.15
            space.region_3d.view_rotation=Vector((-6.1,-5.3,-1.44)).to_track_quat('-Z','Y')
            space.clip_start=.005
            space.clip_end=500.
            space.lens=56.
            space.shading.type='SOLID';space.shading.color_type='MATERIAL'
            space.shading.light='STUDIO';space.shading.show_specular_highlight=True
            space.shading.show_cavity=True;space.shading.cavity_type='WORLD'
            space.overlay.show_floor=False
            space.overlay.show_axis_x=False;space.overlay.show_axis_y=False
            space.overlay.show_cursor=False
    bpy.ops.outliner.orphans_purge(do_recursive=True)
    bpy.context.preferences.filepaths.save_version=0
    bpy.ops.file.pack_all()
    for im in bpy.data.images:
        if im.type not in ['IMAGE','UV_TEST']:continue
        assert len(im.packed_files),im.name
        # Keep packed image datablocks independent of any machine's file tree.
        path='//Textures/Toro_crest.png' if im.name.startswith('Toro') else ('//Textures/Twill_normal.png' if im.name.endswith('normal') else '//Textures/Twill.png')
        if im.name=='Toro | crest relief':path='//Textures/Toro_crest_relief.png'
        im.filepath_raw=path
        for fp in im.packed_files:fp.filepath=path
        log('Packed',im.name,im.size[:],im.file_format)
    bpy.context.view_layer.update()
    res=bpy.ops.wm.save_as_mainfile(filepath=str(ROOT/'exterior.blend'),compress=True,relative_remap=False)
    assert res=={'FINISHED'},res
    log('Saved',ROOT/'exterior.blend')
def export_master():
    out=ROOT/'exterior.glb'
    for o in body.objects:o.select_set(True)
    bpy.context.view_layer.objects.active=body.objects[0]
    args=dict(filepath=str(out),export_format='GLB',check_existing=False,
              export_yup=True,export_apply=True,export_normals=True,export_texcoords=True,export_tangents=True,
              export_cameras=False,export_lights=False,export_animations=False,export_skins=False,
              export_morph=False,export_materials='EXPORT',export_image_format='AUTO',
              export_hierarchy_full_collections=True,export_extras=False,use_selection=True)
    res=bpy.ops.export_scene.gltf(**args)
    assert res=={'FINISHED'},res
    with open(out,'rb') as f:
        magic,v,n,L,c=struct.unpack('<5I',f.read(20))
        assert magic==0x46546c67 and v==2 and c==0x4e4f534a and n==out.stat().st_size
        glb=json.loads(f.read(L))
    log('GLB object counts',len(glb['nodes']),len(glb['meshes']),len(glb['materials']))
    log('GLB textures',glb.get('images'))
    log('GLB root nodes',[glb['nodes'][i].get('name') for i in glb['scenes'][0]['nodes']][:5])
    for m in glb['materials']:
        if m['name'].startswith(('Glass |','Optics | clear','Optics | boro','Carbon |','Arancio | t','Crest | gold and')):
            log('Surface',m)
    assert len(glb.get('images',[]))==4
    assert all('uri' not in im for im in glb['images'])
    assert all(m.get('alphaMode')=='BLEND' for m in glb['materials'] if m['name'].startswith(('Glass |','Optics | clear','Optics | boro')))
    log('Saved',out)
save_master()
export_master()
