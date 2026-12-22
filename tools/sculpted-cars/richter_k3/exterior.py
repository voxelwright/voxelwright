"""Build the Richter K3 exterior in Blender 4.2 LTS.

Run from the study directory with
    blender --background --factory-startup -t 2 --python-exit-code 1 -P exterior.py -- deliver none

Use "panels none" in place of "deliver none" to write the L0/L1 painted
sheets in panels/ for the game build, without overwriting the Blender master.
The optional view argument can be e01,e02,d02,d04 followed by width and samples.
Render helpers are created after saving and exporting the exterior. No studio
objects, external assets or python modules are required to open the saved scene.

The generator uses the Blender Python distribution and its NumPy. The companion
ext_work/pythonlibs folder supplies Shapely 2, SciPy 1.13 and triangle. The model
is authored in millimetres, with mesh coordinates in metres. The origin is the
midpoint between axles on the ground. Front is +X and left is +Y.
"""
import bpy, math, os, sys, time, gc
from pathlib import Path
from contextlib import contextmanager
from math import pi, tau, sin, cos, sqrt, atan2, radians
from mathutils import Vector, Matrix
ROOT=Path(__file__).resolve().parent
HERE=ROOT/"ext_work"
sys.path.append(str(HERE/'pythonlibs'))
sys.path.insert(0,str(ROOT))
from body import arch_unit, belt, fade, fit, hub, rho, rise, taper
import numpy as np
from scipy.interpolate import CubicSpline, make_interp_spline, PchipInterpolator, Akima1DInterpolator
from scipy.spatial import cKDTree
from scipy.ndimage import gaussian_filter1d
from functools import lru_cache
import shapely as sh
from shapely.geometry import Polygon, LineString, Point, box, MultiPolygon
from shapely.geometry.polygon import orient
from shapely.ops import unary_union
import triangle
START=time.time()
def log(*a): print('K3 %5.1fs'%(time.time()-START), *a,flush=True)
args=sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else []
stage=args[0] if args else 'deliver'
views=(args[1] if len(args)>1 else 'none').split(',')
width=int(args[2]) if len(args)>2 else 1500
samples=int(args[3]) if len(args)>3 else 8
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=bpy.context.scene
scene.unit_settings.system='METRIC'
scene.unit_settings.length_unit='METERS'
scene.unit_settings.scale_length=1
scene.render.engine='CYCLES'
cprefs=bpy.context.preferences.addons['cycles'].preferences
cprefs.compute_device_type='OPTIX'
cprefs.get_devices()
for d in cprefs.devices: d.use=(d.type=='OPTIX')
scene.cycles.device='GPU'
scene.cycles.samples=64
scene.cycles.max_bounces=10
scene.cycles.transparent_max_bounces=18
scene.cycles.transmission_bounces=8
scene.cycles.use_denoising=True
scene.cycles.use_adaptive_sampling=True
scene.cycles.adaptive_threshold=.012
scene.render.resolution_percentage=100
scene.render.resolution_x=1920
scene.render.resolution_y=1080
scene.render.image_settings.file_format='PNG'
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.world=bpy.data.worlds.new('Neutral daylight')
scene.world.use_nodes=True
scene.world.node_tree.nodes['Background'].inputs[0].default_value=(.53,.56,.61,1)
ext=bpy.data.collections.new('Exterior')
scene.collection.children.link(ext)
bpy.context.preferences.filepaths.save_version=0
# Material values in linear light
def mat(name, rgb, metal=0, rough=.3, coat=0, cr=.10, spec=.5, emit=0, trans=0, alpha=1, ior=1.48):
    if np.isscalar(rgb): rgb=(rgb,)*3
    a=bpy.data.materials.new('K3  '+name)
    a.use_nodes=True
    a.diffuse_color=(*rgb,alpha)
    a.metallic=metal
    a.roughness=rough
    p=a.node_tree.nodes['Principled BSDF']
    for k,v in {'Base Color':(*rgb,1),'Metallic':metal,'Roughness':rough,'Coat Weight':coat,'Coat Roughness':cr,'Specular IOR Level':spec,'Transmission Weight':trans,'IOR':ior,'Alpha':alpha,'Emission Color':(*rgb,1),'Emission Strength':emit}.items():
        if k in p.inputs: p.inputs[k].default_value=v
    if alpha<1:
        a.surface_render_method='BLENDED'
        a.use_transparency_overlap=True
    return a
paint=mat('Glacier pearl • clearcoat',(.79,.784,.778),.269,.254,.91,.091)
paint2=mat('Glacier pearl • returns',(.53,.523,.519),.16,.32,.52,.16)
seal=mat('Weatherstrip',(.008,.009,.011),0,.43,spec=.29)
deep=mat('Shadow gap',.0022,0,.68,spec=.08)
liner=mat('Fibre wheelhouse',(.011,.0115,.012),0,.77,spec=.16)
trim=mat('Basalt textured polymer',(.016,.017,.019),.04,.38,spec=.32)
black=mat('Obsidian piano lacquer',(.004,.0048,.0068),.26,.186,.55,.095)
onyx=mat('Graphite satin',(.023,.024,.028),.38,.32,.25,.19)
gun=mat('Smoked nickel',(.086,.091,.10),.78,.245,.18,.14)
chrome=mat('Bright rhodium',(.704,.733,.76),1,.148,.19,.09)
alu=mat('Machined satin',(.51,.52,.54),.92,.255,.19,.14)
steel=mat('Polished steel',(.4,.415,.43),.97,.185)
mirror=mat('Mirror silver',(.57,.626,.658),1,.038,.08,.05)
ceramic=mat('Black ceramic frit',(.004,.005,.006),.13,.21,.54,.084)
optics=mat('Smoked optics',(.018,.021,.028),.38,.18,.64,.08)
clear=mat('Optical polycarbonate',(.78,.827,.868),.03,.076,.56,.063,.42,alpha=.088)
crystal=mat('Projector glass',(.031,.043,.06),.55,.065,.36,.056,.58,alpha=.337)
diffuse=mat('White light guide',(.385,.407,.429),.47,.21,.33,.12,emit=.03)
red=mat('Garnet reflector',(.338,.0018,.0047),.38,.173,.57,.103,emit=.075)
ruby=mat('Ruby light guide',(.564,.003,.009),.31,.206,.49,.118,emit=.165)
oxblood=mat('Black cherry lens',(.056,.0018,.0035),.38,.172,.64,.069)
blue=mat('Cobalt enamel',(.012,.172,.52),.39,.22,.6,.078)
scarlet=mat('Vermilion enamel',(.422,.007,.013),.33,.193,.6,.084)
wind=mat('Laminated glass • windscreen',(.032,.055,.064),.18,.088,.53,.062,.54,alpha=.457)
door_glass=mat('Solar glass • side',(.021,.044,.048),.24,.083,.58,.063,.56,alpha=.553)
privacy=mat('Privacy glass • aft',(.009,.013,.018),.25,.086,.59,.08,.58,alpha=.812)
pano=mat('Panoramic roof glass',(.008,.011,.015),.21,.111,.54,.072,.58,alpha=.902)
heater=mat('Heater filament',(.078,.047,.027),.43,.45)
# additional Fresnel reflection for thin panes in Cycles, glTF reads principled alpha
def fresnel(m,val):
    nt=m.node_tree
    fac=nt.nodes.new('ShaderNodeLayerWeight')
    fac.location=(-730,60)
    fac.inputs['Blend'].default_value=.38
    node=nt.nodes.new('ShaderNodeMath')
    node.operation='MULTIPLY_ADD'
    node.location=(-485,50)
    nt.links.new(fac.outputs['Fresnel'],node.inputs[0])
    node.inputs[1].default_value=1-val
    node.inputs[2].default_value=val
    nt.links.new(node.outputs[0],nt.nodes['Principled BSDF'].inputs['Alpha'])
# geometry helpers
A=lambda p:np.asarray(p,dtype=np.float64)
mix=lambda a,b,t:a+(b-a)*t
sat=lambda x:np.clip(x,0.,1.)
def ease(a,b,x):
    t=sat((x-a)/(b-a));return t*t*(3-2*t)
def gauss(x,w): return np.exp(-(x/w)**2)
def v3(x,y,z):return np.stack(np.broadcast_arrays(x,y,z),axis=-1)
def unit(v):return v/np.maximum(1e-14,np.linalg.norm(v,axis=-1,keepdims=True))
def span(a,b,n):return np.linspace(a,b,n)
def spl(points,method='cs',ends='natural'):
    q=A(points)
    q=q[np.argsort(q[:,0])]
    val=q[:,1] if q.shape[1]==2 else q[:,1:]
    if method=='p':return PchipInterpolator(q[:,0],val)
    if method=='a':
        f=Akima1DInterpolator(q[:,0],val,method='makima'); f.extrapolate=True; return f
    return CubicSpline(q[:,0],val,bc_type=ends)
def path2(q,n=32,closed=False):
    q=A(q)
    if closed:q=np.vstack((q,q[0]))
    t=np.hstack(([0.],np.cumsum(np.linalg.norm(np.diff(q,axis=0),axis=1)**.8)))
    return CubicSpline(t,q,bc_type='periodic' if closed else 'natural')(np.linspace(0,t[-1],n,endpoint=not closed))
def bez(q,n=24):
    q=A(q);t=span(0,1,n)[:,None,None]; p=q[None,:,:]
    for _ in range(len(q)-1):p=(1-t)*p[:,:-1,:]+t*p[:,1:,:]
    return p[:,0]
def rounded(q,r=4,n=8):
    # quadratic tangencies, distances are measured along the adjoining lines
    p=A(q); out=[]
    for i,a in enumerate(p):
        b=p[i-1]; c=p[(i+1)%len(p)]
        d=r if np.isscalar(r) else r[i]
        if d<=0:out.append(a);continue
        e=a+unit(b-a)*min(d,np.linalg.norm(b-a)*.488)
        f=a+unit(c-a)*min(d,np.linalg.norm(c-a)*.488)
        out.extend(bez([e,a,f],n))
    return np.array(out)
def poly(q,r=0,n=8):
    if not np.isscalar(r) or r:q=rounded(q,r,n)
    p=Polygon(q)
    return p if p.is_valid else p.buffer(0)
def smoothpoly(q,n=80):return Polygon(path2(q,n,True))
def oval(x,z,a,b,n=56,k=2,angle=0):
    t=span(0,tau,n+1)[:-1]
    c=np.cos(t);s=np.sin(t)
    # ray intersection avoids wide first edges for superellipses
    h=(np.abs(c)**k+np.abs(s)**k)**(-1/k)
    dx=a*h*c; dz=b*h*s
    return Polygon(np.column_stack((x+dx*cos(angle)-dz*sin(angle),z+dx*sin(angle)+dz*cos(angle))))
def rect(x,y,w,h,r):
    if r<=0:return box(x-w/2,y-h/2,x+w/2,y+h/2)
    return box(x-w/2+r,y-h/2+r,x+w/2-r,y+h/2-r).buffer(r,quad_segs=9)
def puff(p,d):return p.buffer(d,quad_segs=5,join_style='round')
def stroke(q,r,cap='round'):return LineString(q).buffer(r,cap_style=cap,quad_segs=8)
def ring(p,w):return p.difference(puff(p,-w))
def outline(p):return A(p.exterior.coords)[:-1]
def looped(a):return np.vstack((a,a[:1]))
def segment(q,step=10):return A(sh.segmentize(LineString(q),step).coords)
def plane(origin,du,dv,dn):
    o=A(origin); a=A(du); b=A(dv); c=A(dn)
    return lambda u,v,d: o+np.asarray(u)[...,None]*a+np.asarray(v)[...,None]*b+np.asarray(d)[...,None]*c
def offset(F,h):
    return lambda u,v,d:F(u,v,d+h)
def fmap(F,xz,d=0):
    p=A(xz)
    return F(p[...,0],p[...,1],d)
def frame(F,u,v,d=0):
    a=F(u+.05,v,d)-F(u-.05,v,d)
    b=F(u,v+.05,d)-F(u,v-.05,d)
    c=F(u,v,d+.05)-F(u,v,d-.05)
    n=unit(np.cross(a,b))
    sign=1 if np.median(np.sum(c*n,axis=-1))>=0 else -1
    return a,b,n*sign,sign
BOTH=False
SUFFIX=''
@contextmanager
def pair():
    global BOTH
    old=BOTH;BOTH=True
    try:yield
    finally:BOTH=old
def mesh(name,coords,faces,mats,mi=None,normals=None,smooth=True,flip=False):
    p=A(coords).reshape(-1,3)
    if name.startswith('Liftgate insignia'):
        # The metal medallion sits on its tangent plane as a rigid part.
        p=p+[0,0,rise(1106)]
    else:p,normals=fit(p,normals)
    p=p*.001
    if not np.isfinite(p).all():raise ValueError(name+' has non-finite vertices')
    if not isinstance(mats,(list,tuple)):mats=[mats]
    if isinstance(faces,np.ndarray):faces=faces.tolist()
    ob=None
    for side in ([1,-1] if BOTH else [1]):
        nm=name+('.L' if side==1 else '.R') if BOTH else name+SUFFIX
        sc=A([1,side,1])
        geo=bpy.data.meshes.new(nm)
        fs=[f[::-1] for f in faces] if bool(flip)!=(side<0) else faces
        geo.from_pydata((p*sc).tolist(),[],fs,shade_flat=False)
        for m in mats:geo.materials.append(m)
        if mi is not None:geo.polygons.foreach_set('material_index',np.asarray(mi,dtype=np.int32))
        if not smooth:geo.polygons.foreach_set('use_smooth',np.zeros(len(fs),dtype=np.bool_))
        if normals is not None:
            ns=A(normals).reshape(-1,3)*sc
            geo.normals_split_custom_set_from_vertices(ns.tolist())
        geo.update()
        ob=bpy.data.objects.new(nm,geo)
        ext.objects.link(ob)
    return ob
def quads(m,n,cyc_u=False,cyc_v=False):
    rows=np.arange(m if cyc_v else m-1)[:,None]; cols=np.arange(n if cyc_u else n-1)[None,:]
    a=rows*n+cols;b=rows*n+(cols+1)%n;c=((rows+1)%m)*n+(cols+1)%n;d=((rows+1)%m)*n+cols
    return np.stack((a,b,c,d),axis=-1).reshape(-1,4)
def grid(name,p,m,cu=False,cv=False,flip=False,ns=None,mi=None,smooth=True):
    p=A(p); nr,nc=p.shape[:2]
    fs=quads(nr,nc,cu,cv)
    if mi is not None:mi=np.repeat(mi,nc if cu else nc-1)
    return mesh(name,p,fs,m,mi,ns,smooth,flip)
def loftcap(name,arr,m,idx=None,flip=False):
    p=A(arr)
    nr,nc=p.shape[:2]
    fs=quads(nr,nc,True).tolist()
    fs.extend([list(range(nc-1,-1,-1)),list(range(nc*(nr-1),nc*nr))])
    if idx is not None:idx=np.concatenate((idx,[0,0]))
    return mesh(name,p,fs,m,idx,flip=flip)
def pathlength(q):
    return np.r_[0.,np.cumsum(np.linalg.norm(np.diff(q,axis=0),axis=1))]
def arcinterp(s,t,q):
    return np.column_stack([np.interp(s,t,p) for p in q.T])
def flowdir(q,r,closed=True):
    # Smooth the offset field along physical arc length. Converging normals at a
    # tight inside radius cannot be extended as far as those on a straight run.
    if closed:qq=looped(q)
    else:qq=q
    t=pathlength(qq)
    if r<.01:return unit(np.gradient(q,axis=0))
    count=int(np.clip(np.ceil(3.75*t[-1]/r),60,8192))
    s=span(0,t[-1],count+1)
    sample=arcinterp(s,t,qq)
    vectors=unit(sample[1:]-sample[:-1])
    smooth=gaussian_filter1d(vectors,1.06*r*count/t[-1],axis=0,mode='wrap' if closed else 'nearest')
    if closed:
        smooth=np.vstack((smooth[-1],smooth,smooth[0]))
        ts=(np.arange(-1,count+1)+.5)*t[-1]/count
    else:ts=(np.arange(count)+.5)*t[-1]/count
    return arcinterp(t[:len(q)],ts,smooth)
def right_field(q,r):
    dr=flowdir(q,r)
    return np.column_stack((dr[:,1],-dr[:,0]))
def smcap(q,rad):
    a=unit(q-np.roll(q,1,axis=0));b=unit(np.roll(q,-1,axis=0)-q);c=unit(a+b)
    tight=np.maximum(.79,np.sum(c*a,axis=1))[:,None]
    dir0=np.column_stack((c[:,1],-c[:,0]))/tight
    seg=np.roll(q,-1,axis=0)-q
    adj=seg+rad*(np.roll(dir0,-1,axis=0)-dir0)
    if np.min(np.sum(unit(seg)*adj,axis=1))<.0001:
        return right_field(q,rad)
    return dir0
def sweep(name,path,r,material,n=10,closed=False,up=None,aspect=1):
    a=A(path)
    if len(a)<2:return
    if closed and np.linalg.norm(a[0]-a[-1])<1e-4:a=a[:-1]
    if closed:
        t=unit(flowdir(a,float(np.max(r))*1.23))
    else:t=unit(np.gradient(a,axis=0))
    if up is None:up=np.eye(3)[np.argmin(np.max(np.abs(t),axis=0))]
    b=unit(np.cross(t,A(up)));c=unit(np.cross(t,b))
    angle=span(0,tau,n+1)[:-1,None]
    rr=np.broadcast_to(r,len(a))[:,None,None]
    p=a[:,None,:]+rr*(np.cos(angle)*b[:,None,:]+aspect*np.sin(angle)*c[:,None,:])
    fs=quads(len(a),n,True,closed).tolist()
    if not closed:
        fs.extend([list(range(n-1,-1,-1)),list(range((len(a)-1)*n,len(a)*n))])
    return mesh(name,p,fs,material)
def line(name,F,points,r,material,d=0,n=10,closed=False,step=9,up=None):
    q=segment(looped(A(points)) if closed else points,step)
    return sweep(name,fmap(F,q,d),r,material,n,closed,up)
def bead(name,F,P,r,material,d=0,n=10,step=8):
    return line(name,F,outline(P),r,material,d,n,True,step)
def bulbs(name,center,r,m,seg=48,rings=22,base=None):
    a=span(0,tau,seg+1)[:-1];b=span(-pi/2,pi/2,rings+1)[1:-1,None]
    x=np.cos(b)*np.cos(a); y=np.cos(b)*np.sin(a)
    p=v3(x,y,np.sin(b)).reshape(-1,3)
    p=np.vstack((p,[0,0,-1],[0,0,1]))*A(r)
    if base is not None:p=p@A(base)
    fs=quads(rings-1,seg,True).tolist()
    for i in range(seg):
        fs.extend([[len(p)-2,(i+1)%seg,i],[len(p)-1,seg*(rings-2)+i,seg*(rings-2)+(i+1)%seg]])
    return mesh(name,p+A(center),fs,m)
def bounds_grid(P,step,boundary):
    x0,z0,x1,z1=P.bounds
    dx,dz=(step,step) if np.isscalar(step) else step
    if dx>10000 or (x1-x0)<dx*.8 or (z1-z0)<dz*.8:return np.zeros((0,2))
    xx,zz=np.meshgrid(np.arange(x0+dx*.73,x1,dx),np.arange(z0+dz*.73,z1,dz))
    pts=np.column_stack((xx.ravel(),zz.ravel()))
    sh.prepare(P)
    pts=pts[sh.contains_xy(P,pts[:,0],pts[:,1])]
    if len(pts):
        dist=cKDTree(boundary).query(pts)[0]
        pts=pts[dist>.39*min(dx,dz)]
    return pts
def triang(P,step,segment_length=None):
    P=orient(P,1.)
    if not P.is_valid:raise ValueError('Invalid patch')
    dl=segment_length or float(np.min(step))*1.04
    ext=[P.exterior,*list(P.interiors)]
    edges=[];bd=[];offsets=[];holes=[];i=0
    for k,loop in enumerate(ext):
        q=A(sh.segmentize(loop,dl).coords)[:-1]
        keep=np.linalg.norm(q-np.roll(q,-1,0),axis=1)>1e-5
        q=q[keep]
        if len(q)<3:continue
        edges.extend(zip(range(i,i+len(q)),np.roll(np.arange(i,i+len(q)),-1)))
        offsets.append((i,len(q)))
        if k:holes.append(list(Polygon(q).representative_point().coords[0]))
        bd.extend(q);i+=len(q)
    boundary=A(bd)
    inner=bounds_grid(P,step,boundary)
    pts=np.vstack((boundary,inner))
    inp={'vertices':pts,'segments':np.array(edges,dtype=np.int32)}
    if holes:inp['holes']=holes
    out=triangle.triangulate(inp,'pQY')
    return out['vertices'],out['triangles'],offsets
def plate(name,F,P,m,d=0,th=2.4,r=.86,step=12,edge=None,back=None,refine=None,div=3,custom=True):
    """Trimmed sheet with tangential roll and folded return, independent face and back materials."""
    if P.is_empty or P.area<.01:return
    if P.geom_type!='Polygon':
        return [plate(name,F,p,m,d,th,r,step,edge,back,refine,div,custom) for p in P.geoms if p.geom_type in ['Polygon','MultiPolygon']]
    P=sh.remove_repeated_points(P,.003)
    P=P.simplify(.0028,preserve_topology=True)
    r=min(r,max(0,th-.08))
    if r:
        core=P.buffer(-r,quad_segs=3,join_style='mitre',mitre_limit=1.25)
        if core.is_empty or core.geom_type!='Polygon' or len(core.interiors)!=len(P.interiors):
            r=0
        else:P=core.simplify(.004,preserve_topology=True)
    # Share the trimmed domain with the game tessellator, before rolling the edges.
    if stage=='panels' and m==paint and d==0:
        from panel_lod import write_panels
        write_panels(ROOT/'panels', name, SUFFIX, BOTH, F, P, frame)
    uv,tri,offs=triang(P,step,refine)
    npts=len(uv)
    u,v=uv.T
    a,b,ns,sign=frame(F,u,v,d)
    xyz=F(u,v,d)
    fs=tri.tolist(); mi=[0]*len(fs); mats=[m]
    if edge and edge not in mats:mats.append(edge)
    if back and back not in mats:mats.append(back)
    edge_i=mats.index(edge or m); back_i=mats.index(back or edge or m)
    points=[xyz];norms=[ns]
    if th>0:
        rear=F(u,v,d-th)
        profile=[]
        if r:
            profile=[(r*sin(t),r*(1-cos(t)),t) for t in span(0,pi/2,div+1)[1:]]
        if r and th>r*1.25:profile.append((r,th-min(r*.48,(th-r)*.4),pi/2))
        profile.append((0,th,pi))
        total=npts
        for i,n in offs:
            sl=slice(i,i+n)
            q=uv[sl]
            ta=unit(q-np.roll(q,1,axis=0));tb=unit(np.roll(q,-1,axis=0)-q)
            direction=unit(ta+tb)
            normal2=np.column_stack((direction[:,1],-direction[:,0]))
            side2=smcap(q,r) if r else normal2
            tang=unit(a[sl]*direction[:,0,None]+b[sl]*direction[:,1,None])
            out=unit(sign*np.cross(tang,ns[sl]))
            prev=i
            for k,(dr,dep,ang) in enumerate(profile):
                coords=fmap(F,q+side2*dr,d-dep)
                if k==len(profile)-1:rear[sl]=coords
                points.append(coords);norms.append(ns[sl]*cos(ang)+out*sin(ang))
                ids=np.arange(n); nxt=np.roll(ids,-1)
                fs+=np.column_stack((prev+nxt,prev+ids,total+ids,total+nxt)).tolist()
                mi+=[edge_i if k>=div else 0]*n
                prev=total;total+=n
        # rear is connected to the bottom of the walls via shared boundary indices
        remap=np.arange(npts)+total
        acc=npts
        for i,n in offs:
            remap[i:i+n]=np.arange(n)+acc+(len(profile)-1)*n
            acc+=len(profile)*n
        bdcount=sum(n for _,n in offs)
        remap[bdcount:]-=bdcount
        points.append(rear[bdcount:]);norms.append(-ns[bdcount:])
        fs+=remap[tri[:,::-1]].tolist();mi+=[back_i]*len(tri)
    return mesh(name,np.vstack(points),fs,mats,mi,np.vstack(norms) if custom else None,True,sign<0)
def bezel(name,F,P,profile,m,indices=None,step=6,flip=False,close=False):
    """Sweep a (signed planar inset, depth) section along an opening."""
    q=outline(orient(P,1.))
    q=segment(looped(q),step)[:-1]
    a=unit(q-np.roll(q,1,axis=0));b=unit(np.roll(q,-1,axis=0)-q)
    c=unit(a+b)
    right=np.column_stack((c[:,1],-c[:,0]))
    right=right_field(q,max(abs(h) for h,_ in profile))
    if profile[-1]==profile[0]:
        profile=profile[:-1]
        close=True
    pts=[fmap(F,q-h*right,d) for h,d in profile]
    _,_,_,s=frame(F,q[:,0],q[:,1],profile[0][1])
    if close:
        section=A(profile)
        a,b=section.T
        if (a*np.roll(b,-1)-b*np.roll(a,-1)).sum()>0:flip=not flip
    return grid(name,pts,m,True,close,(s<0)!=flip,mi=indices)
def slit(name,F,q,w=3,d=-1,depth=4,m=deep):
    return plate(name,F,stroke(q,w/2),m,d,depth,.22,15,refine=9)
def seal_gap(name,F,P,w=6,d=-3):
    return plate(name,F,puff(P,w/2).difference(puff(P,-w/2)),deep,d,0,0,18,refine=9)
def bulk(name,F,Q,m,d=0,th=2,r=.5,step=18):
    return plate(name,F,unary_union(Q),m,d,th,r,step)
log('Build started',stage,[(a.name,a.type) for a in cprefs.devices if a.use])

# SHELL
# Master perimeter is developed from side stations, forward to the grille at +3000,
# aft to liftgate centreline at -3200. Tangent continuous around both ends.
UF,UR=3000.,-3200.
def local_front(q):
    return sh.affinity.affine_transform(q,[-1,0,0,1,UF,0])
def local_rear(q):
    return sh.affinity.affine_transform(q,[1,0,0,1,UR,0])
def reflect(q):
    return sh.affinity.scale(q,xfact=-1,yfact=1,origin=(0,0))
def sym(q):
    a=sh.set_precision(q,.00001)
    return sh.set_precision(a.union(reflect(a)),0)
def rear_station(q):return sh.affinity.translate(q,xoff=-UR)
def doubled(q):
    q=A(q)
    return np.vstack((q[:0:-1]*[-1,1],q))
# nose and tail plans with stations at roughly one mm per mm
front_plan=spl([(0,2264,0),(220,2258,219),(425,2236,422),(600,2202,592),(725,2165,709),(815,2122,789),(900,2059,851),(990,1979,894),(1100,1888,913),(1200,1800,919),(1350,1650,920),(1600,1400,920)])
rear_plan=spl([(0,-2428,0),(255,-2424,255),(485,-2407,485),(625,-2389,623),(720,-2369,714),(800,-2344,789),(870,-2307,842),(963,-2239,888),(1075,-2133,913),(1185,-2016,924),(1340,-1860,926),(1460,-1740,925),(1600,-1600,925)])
front_z=spl([(180,-110),(240,-78),(266,-43),(299,-15),(324,0),(345,1),(373,-8),(420,-9),(520,3),(571,5),(621,-3),(682,-25),(738,-41),(800,-47),(856,-56),(906,-74),(990,-98),(1050,-120)],'a')
rear_z=spl([(170,145),(265,84),(310,41),(338,20),(391,1),(435,-7),(480,-10.56),(522,0),(552,24),(590,64),(630,81),(682,80),(747,79),(820,74),(887,63),(940,55),(998,52),(1042,49),(1092,52),(1128,55.6),(1141,58.3),(1147,60.59),(1153,66.88),(1180,91),(1230,129),(1260,154),(1350,216)],'a')
# hood edge from the crown over the grilles to the meeting point at the A post
hood_edge=spl([(0,863),(31,864),(57,886),(93,901),(180,910),(284,909),(363,904),(416,888),(449,866),(497,876),(595,895),(737,921),(865,940),(1000,955),(1120,971),(1240,994),(1390,1038),(1610,1081),(1870,1111),(2020,1127),(2120,1135),(2200,1140)],'a')
def hood_h(u):return hood_edge(UF-u)
roof_arc=spl([(-1850,1560),(-1670,1578),(-1320,1607),(-970,1623),(-590,1629),(-300,1626),(-60,1611),(95,1588),(216,1551),(270,1527), (361,1478)])
# daylight-opening upper perimeter from windshield base to hatch
a_curve=spl([(178,1565),(235,1543),(304,1504),(455,1409),(618,1299),(756,1203),(880,1135),(975,1100)],'a')
d_curve=spl([(-2490,1182),(-2440,1215),(-2320,1289),(-2190,1368),(-2030,1468),(-1910,1535),(-1840,1561),(-1760,1571)],'a')
def top_z(u):
    u=np.asarray(u)
    return np.where(u>880,hood_h(u), np.where(u>216,a_curve(u),np.where(u< -1840,d_curve(u),roof_arc(u))))
# Rolled sections. The control polygon describes the tangent planes of a stamping.
# Closely spaced stations set a tight break, long runs fair the broad reflections.
def section(points):
    from scipy.interpolate import BSpline
    n=len(points)-3
    curve=BSpline(np.r_[[0]*3, np.arange(n+1), [n]*3], A(points), 3)
    x,y=curve(span(0,n,24*n+1)).T
    return CubicSpline(x,y,bc_type='natural')

# The long door pressings are developed from the same waistline on every panel.
# A single lower section runs up from the sill to the shoulder. Its break follows
# the sill kick, without letting that line continue onto the bumper corners.
rocker=section([(146,712),(218,826),(248,878),(257,883),(326,893),
                (345,896),(355,895),(364,886),(372,873),(381,872),(413,886),
                (471,904),(497,911),(505,912.8),(511,912.3),(534,907),
                (577,900.8),(632,903.8),(718,914.7),(795,913.4),
                (900,910),(1060,883)])
waist=section([(-486,901),(-396,911.7),(-300,914.2),(-214,913),
               (-157,906.9),(-128,901.3),(-89,884.9),(-41,852.6),
               (-13,830.8),(1,825.4),(132,785),(272,737),(407,678),
               (487,633),(527,573),(650,408)])
shoulder=section([(-195,0),(-168,0),(-136,-.6),(-108,-3.9),(-72,-12.8),
                  (-54,-14.65),(-35,-12.7),(-12,-5.8),(-3,-1.2),
                  (1,.34),(6,.25),(28,0),(63,0)])

def side_y(u,z):
    b=belt(u)
    s=z-b
    rear=gauss(u+1504,597)
    fore=gauss(u-1490,515)
    channel=fade(1230,597,np.abs(u+18))
    # Keep the rocker straight. The swage between the arches climbs towards the tail.
    rise=.034*u*fade(369,504-.034*u,z)
    lower=rocker(z+rise)
    apron=914.5-.000135*(z-630)**2
    lower=mix(lower,apron,fade(840,1240,np.abs(u)))
    y=mix(lower,waist(s),fade(654,834,z))
    y+=(14.1*rear+7.8*fore)*fade(49,-157,s)*fade(465,838,z)
    y+=1.5*gauss(u+100,1190)
    y+=channel*shoulder(np.clip((s+131)/(.51+.49*channel),-195,63))

    # The front wing is one continuous roll from the hood shut to the wheel.
    # Extend the hood line through the foot of the A-post before blending it
    # into the door. The windshield rake must not be stamped into the wing.
    station=np.clip(u,515,2020)
    drop=hood_h(station)-z
    edge=edge_width(station)
    depth=drop/np.hypot(1,np.minimum(drop,0)/16)
    wing=edge+(925-edge)*(1-np.exp(-depth/88))
    y=mix(y,wing,fade(553,880,u)*fade(333,47,drop))
    # The roll into the header and the return into the rear light.
    dist=roof_arc(np.clip(u,-1870,220))-z
    roofw=610+12*gauss(u+570,838)-11*gauss(u+1750,360)
    roll=fade(126,-9,dist)*fade(550,90,u)*fade(-2190,-1760,u)
    # Roll the last part of the rail over the rear headlining. The steeper
    # tangent at the roof leaves room for the upholstered inner pillar.
    cap=roofw+dist*(1.84-.0061*dist)
    aft=mix(y,cap,fade(148,39,dist))
    y=mix(mix(y,roofw+.75*dist-.00285*dist**2,roll),aft,fade(-1140,-1780,u))
    y-=4*gauss(u+1830,430)*fade(20,372,s)

    # Form the folded lip and shoulder from a single radial section. One
    # convex crown above the opening, with a planar land next to the trim.
    r=rho(u,z)
    arch=936.05-.000188*(z-553)**2
    arch+=14.4*fade(460,556,r)*fade(519,823,z)
    y=mix(arch,y,fade(478,672,r))

    # Finger pockets finish tangentially against the paint at both edges.
    for a,h in handles:
        radius=np.hypot((u-a)/118,(z-h+(u-a)*.046)/51)
        y-=24*fade(1.05,.10,radius)
    return y
handles=[(-135.,1018.),(-1140.,1059.)]
# Cross-sections of the two corners. Each duct has a single folded brow,
# a slightly raked face, and a return into the chin. Carry that entire
# section across the bumper instead of building the lip out of local bulges.
duct=section([(186,-137),(258,-79),(304,-48),(322,-45),
              (334,-47),(355,-53),(414,-54),(562,-49),(612,-46),
              (630,-45),(689,-24),(705,-21),(710,-21),(715,-24),
              (744,-39),(793,-47),(849,-55),(952,-88),(1090,-132)])
def front_section(p,z):
    k=fade(418,726,p)
    station=z-.052*(p-706)+31*fade(604,426,p)+28*fade(818,1022,p)
    side=duct(mix(z,station,fade(433,615,z)))
    return mix(front_z(z),side,k)

# A single radiused crease bounds the recessed plate. Combining the distances
# to its floor and its tapered sides rounds the corners without pinching them.
gate=section([(562,34),(595,74),(624,82),(686,92),(697,93),
              (707,92),(776,81),(861,68),(950,53),(1038,48),
              (1115,54),(1136,57),(1146,59),(1151,63),
              (1164,78),(1245,140),(1300,180)])
def plate_recess(p,z):
    floor=z-800
    side=.7*(361+.85*floor-p)
    dist=(floor+side-np.hypot(floor-side,30))*.5
    return 37*fade(-9,53,dist)*fade(1046,1024,z)*fade(553,358,p)

def tail_section(p,z):
    # The bumper shelf kicks up towards the bottom of each outlet.
    h=z-77*fade(550,877,p)*fade(382,603,z)*fade(854,734,z)
    panel=mix(rear_z(h),gate(np.maximum(h,562)),fade(562,628,h))
    return panel+plate_recess(p,z)

def raw_hull(u,z,d=0):
    u,z,d=np.broadcast_arrays(u,z,d)
    p=UF-u;q=u-UR
    pf=np.clip(p,0,1500);qr=np.clip(q,0,1600)
    # normal extension is blended between the flat flanks and both rounded ends
    fx,fy=np.moveaxis(front_plan(pf),-1,0)
    rx,ry=np.moveaxis(rear_plan(qr),-1,0)
    a=fade(1150,684,pf); b=fade(1240,645,qr)
    az=np.clip(z,200,1070); bz=np.clip(z,209,1280)
    fx+=front_section(pf,az)*a
    fy-=fade(570,954,pf)*(46*fade(681,988,az)+33*fade(520,234,az))
    rx+=tail_section(qr,bz)*b
    ry-=fade(587,1006,qr)*(28*fade(741,1140,bz)+42*fade(519,228,bz)+63*fade(1084,1262,bz))
    sy=side_y(np.clip(u,-2225,2027),z)
    rear_t=fade(-1830,-2225,u)
    front_t=fade(1720,2027,u)
    x=mix(mix(u,fx,front_t),rx,rear_t)
    y=mix(mix(sy,fy,front_t),ry,rear_t)
    # d is local outward travel for returns and exterior trim
    angle=(ease(1160,595,p)-ease(1250,632,q))*pi*.5
    return v3(x+np.sin(angle)*d,y+np.cos(angle)*d,z+0*d)
# Control tangent flow into the roof, swept windscreen and headlamp shoulders
edge_width=spl([(-2440,703),(-2330,693),(-2130,660),(-1930,620),(-1840,606),(-1690,603),(-1200,614),(-670,622),(-170,619),(36,614),(136,610),(216,613),(307,638),(493,688),(696,740),(819,765),(880,776),(983,791),(1160,801),(1410,803),(1610,797),(1810,782),(1880,773),(1970,759),(2090,730),(2200,692),(2300,642),(2410,565),(2510,482),(2610,390),(2720,280),(2830,170),(3000,0)],'a')
edge_x=spl([(-2440,-2195),(-2250,-2094),(-2050,-1976),(-1900,-1875),(-1840,-1839),(-1670,-1670),(-1440,-1440)],'a')
kn=span(-2440,3000,1801)
base_edge=raw_hull(kn,top_z(kn))
ychange=spl(np.column_stack((kn,edge_width(kn)-base_edge[:,1])),'p')
xchange=spl(np.column_stack((kn,(edge_x(np.minimum(kn,-1440))-base_edge[:,0])*ease(-1550,-1770,kn))),'p')
xfront=spl([(1680,1680),(1780,1780),(1880,1875.3),(1960,1935),(2070,2001),(2200,2066),(2350,2123),(2500,2162),(2670,2184),(2830,2195),(3000,2199)],'a')
xfchange=spl(np.column_stack((kn,(xfront(np.maximum(kn,1680))-base_edge[:,0])*ease(1700,1820,kn))),'p')
post_joint=spl([(687,1109),(716,1105),(792,1119),(880,1136),(899,1140)])
# Cut horizontal sections from the edge of the rear window to the flank.
# Keep the tangent continuous all the way around the D post. The upper gate
# has a shared endpoint with this section on both sides of its shut line.
posts=span(-2440,-1840,401)
post_at_height=PchipInterpolator(d_curve(posts),posts)
def quarter(u,z,d,xyz):
    on=fade(982,1140,z)*fade(-1600,-1840,u)
    if not np.any(on):return xyz
    st=post_at_height(np.clip(z,1215,1561))
    run=np.maximum(0,1215-z)
    xe=np.where(z>1215,edge_x(st),-2195-.784*run)
    ye=np.where(z>1215,edge_width(st),703+run*(.063+.244*(1-np.exp(-run/28))))
    q=(u-UR)/760
    dz=gate(np.maximum(z,982))-2428
    back_x=tail_section(u-UR,z)-2428+(xe-dz)*(.48*q*q+.52*q**4)
    back_y=760*q-(760-ye)*q**3
    # Redistribute the stations without imprinting the window rake on the
    # curvature. A cubic return has zero slope and curvature at the flank.
    dx=np.maximum(0,xe-st)
    x=u+dx*sat(1-(u-st)/(110+2.76*dx))**2
    reach=np.maximum(145,342-.49*(z-1215))
    t=sat(1-(x-xe)/reach)
    y=side_y(x,z)-(side_y(xe,z)-ye)*t**3
    theta=-ease(1250,632,u-UR)*pi*.5
    xyz[...,0]=mix(xyz[...,0],np.where(u<-2440,back_x,x)+np.sin(theta)*d,on)
    xyz[...,1]=mix(xyz[...,1],np.where(u<-2440,back_y,y)+np.cos(theta)*d,on)
    return xyz

# The rear lamp is a folded lens. Keep the entire red guide on a shallow
# rear-facing plane, then make one tight return to the separate side marker.
# The shoulder above and the bumper below the lens share its outer corner.
lamp_x=section([(500,-2362),(617,-2298),(688,-2287),(748,-2288),(848,-2311),(970,-2330),
                (1026,-2332),(1065,-2330),(1100,-2317),
                (1140,-2287),(1224,-2220),(1360,-2114)])
lamp_y=section([(600,679),(864,679),(982,678),(1049,677),
                (1092,672),(1150,655),(1260,625),(1390,568)])
lamp_corner=section([(607,891),(843,874),(954,866),(1027,859),
                     (1079,853),(1122,843),(1185,809),(1285,732),(1390,684)])
def lamp_return(u,z,d,xyz):
    p=u-UR
    region=fade(526,684,p)*fade(1306,1146,p)
    top=1215+72*fade(763,923,p)
    w=region*fade(555,809,z)*fade(top,1102,z)
    if not np.any(w):return xyz
    dy=(lamp_corner(z)-lamp_y(z))/284
    # A 9 mm rolled edge separates the two faces. Offset inner optical
    # layers over a wider arc so that the deep walls cannot fold over.
    h=p-968
    turn=.5*(h+np.hypot(h,9))
    x=lamp_x(z)+.15*(p-684)+1.008*turn
    y=lamp_y(z)+dy*(p-684)+(.131-dy)*turn-.00019*turn**2
    theta=-pi/2+.164+1.292*fade(873,1071,p)
    xyz[...,0]=mix(xyz[...,0],x+d*np.sin(theta),w)
    xyz[...,1]=mix(xyz[...,1],y+d*np.cos(theta),w)
    return xyz

def skin(u,z,d=0):
    u,z,d=np.broadcast_arrays(u,z,d)
    xyz=raw_hull(u,z,d)
    st=np.clip(u,-2440,3000)
    dist=top_z(st)-z
    # The pillar and the front wing meet at a shut line. Fold the pillar
    # back from the windshield edge with its own constant-radius section.
    mask=fade(146,0,dist)*fade(-2070,-1840,u)*(fade(697,442,u)+fade(945,1140,u))
    xyz[...,1]+=ychange(st)*mask
    xyz[...,0]+=xchange(st)*mask+xfchange(st)*fade(146,0,dist)
    joint=post_joint(np.clip(st,687,880))
    post=fade(128,357,u)*fade(880,875,u)*fade(joint-1.5,joint+1.5,z)
    rake=.622+.287*fade(690,221,u)
    xyz[...,1]=mix(xyz[...,1],edge_width(st)+dist*(rake-.00053*dist)+d,post)
    return lamp_return(u,z,d,quarter(u,z,d,xyz))
# Loft the panel behind the rear wheel in horizontal sections. The width at
# the wheel opening must run out in a single sweep into the lamp corner.
aft_heights=span(200,1260,531)
corner=fit(skin(-2228,aft_heights),None)[0]
rim=fit(skin(-1575,aft_heights),None)[0]
# The lower face tucks behind the tread. Keep the arch crown at full width.
rim[:,1]-=section([(170,79),(254,59),(345,39),(429,32),(540,26),
                   (668,19),(731,17),(808,0),(842,0),(1260,0)])(aft_heights)*fade(845,773,aft_heights)
rear_span=CubicSpline(aft_heights,np.column_stack((corner[:,:2],rim[:,1])))

def hull(u,z,d=0):
    u,z,d=np.broadcast_arrays(u,z,d)
    xyz=skin(u,z,d)
    edge=fade(-2229,-2196,u)*fade(-1575,-1825,u)*fade(1232,1153,z)
    if not np.any(edge):return xyz
    x0,y0,y1=np.moveaxis(rear_span(np.clip(z,200,1260)),-1,0)
    ref=skin(u,z) if np.any(d) else xyz
    x=ref[...,0]
    t=sat((-1575-x)/(-1575-x0))
    y=y1-(y1-y0)*t**2.3
    # Work in the finished cross section and allow the same offset for the
    # folded edge, reflector and side return as on the adjacent skin.
    scale=1-taper(x,z)[0]
    xyz[...,1]+=(y/scale-ref[...,1])*edge
    return xyz

def front(p,z,d=0):return hull(UF-np.abs(p),z,d)*v3(1,np.where(np.asarray(p)<0,-1,1),1)
def rear(p,z,d=0):return hull(UR+np.abs(p),z,d)*v3(1,np.where(np.asarray(p)<0,-1,1),1)
# Body cut lines
def arch(cx,extra=0):
    t=span(0,pi,109)
    c,s=arch_unit(t)
    q=np.row_stack((np.column_stack((cx+(431+extra)*c,360+(428+extra)*s)),[cx-435-extra,246],[cx-435-extra,70],[cx+435+extra,70],[cx+435+extra,246]))
    return Polygon(q)
arches=[arch(c,46) for c in (hub,-hub)]
# lamp outlines in face coordinates
hlens=poly([(478,856),(503,879),(618,903),(838,939),(1020,959),(1158,965),(1204,960),(1258,930),(1264,910),(1187,875),(1052,816),(975,793),(880,784),(572,772),(531,777),(469,807),(463,822)], [10,10,36,65,51,41,19,20,9,20,40,30,35,25,18,15,9])
# Refine the upper brow against the actual bonnet edge
hl_top=span(506,1121,103)
hl_tab=path2([(1121,hood_edge(1121)-3),(1161,970),(1201,967),(1254,932),(1262,915),(1239,899),(1174,868),(1092,831),(1034,809),(960,792),(877,784),(737,778),(597,773),(552,774),(523,780),(478,800),(463,819),(471,839),(491,862),(506,hood_edge(506)-3)],174)
hlens=poly(np.vstack((np.column_stack((hl_top,hood_edge(hl_top)-3)),hl_tab[1:-1])))
tlens=poly([(341,1035),(650,1076),(705,1087),(762,1138),(805,1146),(934,1133),(1083,1111),(1176,1083),(1238,1044),(1239,1023),(1191,984),(1103,922),(1013,899),(613,896),(567,904),(478,937),(402,941)], [4,17,10,18,23,35,46,35,29,9,27,25,40,26,15,24,12])
# Transitions follow the bumper break from the housing to its adjacent arch.
f_split=path2([(1905,874),(1863,831),(1792,795),(1696,751),(1636,730)],37)
r_split=path2([(-2100,948),(-2051,889),(-1979,855),(-1860,828),(-1754,804),(-1672,784),(-1607,763)],42)
# pillars, glass and door shut lines
window=smoothpoly([(712,1100),(643,1092),(442,1099),(-42,1118),(-678,1146),(-1110,1166),(-1351,1181),(-1514,1214),(-1684,1252),(-1784,1277),(-1812,1299),(-1790,1347),(-1721,1430),(-1663,1482),(-1584,1512),(-1381,1545),(-988,1576),(-569,1588),(-252,1581),(-5,1557),(132,1524),(267,1458),(457,1322),(614,1187),(697,1119)],252)
# lower rear door corner terminates in the arch
fc=path2([(688,1111),(717,1103),(755,1042),(790,969),(801,896),(800,773),(792,578),(781,427),(769,372),(775,344),(767,302)],92)
bc=path2([(-427,1565),(-412,1470),(-375,1286),(-350,1136),(-323,1026),(-309,898),(-308,634),(-316,494),(-334,396),(-338,377),(-326,354),(-328,315),(-330,302)],101)
rc=path2([(-1212,1540),(-1253,1412),(-1327,1227),(-1336,1161),(-1353,1098),(-1351,1052),(-1318,959),(-1273,852),(-1246,771),(-1238,718)],79)
side_vent=poly([(983,717),(941,717),(858,570),(837,515),(840,503),(855,510),(898,551),(995,690)], [9,9,14,9,6,6,17,10])
fuel=rect(-1589,1044,254,154,33)
# develop flanks, cut lamp pockets, wheel arches, window and operating seams
topu=np.unique(np.concatenate([span(-2440,-1840,72),span(-1840,216,141),span(216,880,76),span(880,1880,110)]))
side_domain=Polygon(np.vstack([np.column_stack((topu,top_z(topu))),[1928,903],f_split,[1420,248],[-1432,248],r_split[::-1],[-2330,1000],[-2440,1110]]))
door_cut_z=311.
def build_side():
    global SUFFIX,BOTH
    main=side_domain.difference(unary_union([*arches,window,puff(local_front(hlens),1.2),puff(local_rear(tlens),1.2),side_vent]))
    cutlines=[fc,bc,rc,[(-1160,door_cut_z),(1160,door_cut_z)],[(699,1082),(882,1136)]]
    # seam from upper door point forward into the bonnet corner
    post_x=span(687,899,30)
    postseam=np.column_stack((post_x,post_joint(post_x)))
    cutlines[-1]=postseam
    allgaps=unary_union([stroke(q,2.04) for q in cutlines])
    gap_mat=unary_union([stroke(q,4.9) for q in cutlines]).intersection(main)
    parts=main.difference(allgaps)
    pieces=list(parts.geoms) if parts.geom_type=='MultiPolygon' else [parts]
    with pair():
        plate('Door shut channels',hull,gap_mat,deep,-4,0,0,19,refine=12)
        seal_gap('Quarter light weather recess',hull,window,8,-5)
    for p in sorted(pieces,key=lambda c:-c.area):
        if p.area<13:continue
        cen=p.representative_point()
        x,z=cen.x,cen.y
        nm='Lower sill' if z<310 else ('Front wing' if x>780 else ('Front door' if x>-313 else ('Rear door' if x>-1290 else 'Quarter panel')))
        if p.bounds[3]>1400:nm='Roof frame & quarter panel'
        log(nm,'area',round(p.area),'bounds',np.round(p.bounds).astype(int))
        if p.intersects(fuel):
            p=puff(p.buffer(-2.69,join_style='mitre',mitre_limit=2.6),2.69).simplify(.013)
            for s in [1,-1]:
                SUFFIX='.L' if s>0 else '.R'
                F=lambda u,z,d:hull(u,z,d)*[1,s,1]
                plate(nm,F,p.difference(fuel) if s<0 else p,paint,0,6.4,1.19,(9,5.6),edge=paint2,back=paint2,refine=5.34)
            SUFFIX=''
        else:
            with pair():plate(nm,hull,p,paint,0,6.4,1.19,(9,5.6),edge=paint2,back=paint2,refine=5.34)
    F=lambda u,z,d:hull(u,z,d)*[1,-1,1]
    plate('Fuel flap.R',F,puff(fuel,-2.8),paint,.06,5,1.1,7,edge=paint2,back=paint2)
    seal_gap('Filler door recess.R',F,fuel,17,-3.2)
def build_arch():
    for cx,title in [(hub,'Front'),(-hub,'Rear')]:
        # body colour trim, with two radiused bevels and a positive return
        a=arch(cx,44.6).difference(arch(cx,0)).intersection(box(cx-600,248,cx+600,935))
        def ff(x,z,d):
            rr=rho(x,z)-431
            dep=3+6.45*ease(2,19,rr)-5.72*ease(21,46,rr)
            return hull(x,z,d+dep)
        with pair():
            plate(title+' arch • painted lip',ff,a,paint,0,12,1.44,(6,5),edge=paint2,refine=4)
            welt=ring(arch(cx,49.5),7.5).intersection(box(cx-590,249,cx+590,935))
            plate(title+' arch • welt',hull,welt,deep,-4,0,0,17,refine=7)
            # black composite return along wheel sweep and fibre wheelhouse
            q=outline(arch(cx,-.35))[:-4]
            q=np.vstack(([cx+434.6,248],[cx+432,300],q,[cx-432,300],[cx-434.6,248]))
            outside=fmap(hull,q,-6)
            direction=unit((outside-[cx,0,360])*[1,0,1])
            slices=[outside,outside-[0,15,0],outside-[0,31,0]+direction*4]
            for y,r in [(858,11),(798,17),(732,16),(677,7),(636,-5),(606,-18),(591,-32)]:
                pts=outside+direction*r
                pts[:,1]=y
                slices.append(pts)
            grid(title+' wheelhouse • radius',slices,[trim,liner],mi=[0,0]+[1]*(len(slices)-3),flip=True)
            inner=slices[-1]
            P=poly(np.vstack((inner[:,[0,2]],[cx-340,238],[cx+340,238])))
            plate(title+' wheelhouse • inner shield',plane((0,591,0),(1,0,0),(0,0,1),(0,1,0)),P,liner,0,3,1,32)
            for ang in [9,54,127,172]:
                pos=outside[int(ang/180*(len(q)-4))+2].copy()
                pos[1]-=19
                bulbs(title+' arch fastener',pos,(4.9,4.9,4.9),trim,12,6)
build_side()
build_arch()
log('Side structure ready')

# TOP
# Crown, bonnet and all exterior glazing. Each large window is a single optical
# sheet, avoiding dark double refraction and keeping the sightlines open.
roof0=-1839.
roof1=216.
fw=613.3
def roof_x0(y):return roof1+149*(1-(y/fw)**2)
def crown_at(u,t):
    front=ease(-340,216,u)
    rear=ease(-1210,-1840,u)
    return (15.5+18*front+8*rear)*(1-t*t)+(5+3*front+3*rear)*(1-t**8)
def roof(x,y,d=0):
    x,y,d=np.broadcast_arrays(x,y,d)
    # invert the swept windshield header
    a=149*(1-(y/fw)**2)
    x0=np.minimum(x,216)+0*y
    i=ease(-533,216,x0)
    for _ in range(5):
        t=sat((x0+533)/749)
        x0-= (x0+a*t*t*(3-2*t)-x)/(1+a*(6*t-6*t*t)/749)
    rr=edge_width(np.clip(x0,-1840,216))
    z=roof_arc(x0)+crown_at(x0,y/rr)
    return v3(x,y,z+d)
def windscreen(s,h,d=0):
    # h goes from the cowl to the roof header
    t=np.asarray(h)/664
    r=np.asarray(s)/fw
    station=880-h
    y=edge_width(station)*r
    x=station+(187-38*t+32*t*(1-t))*(1-r*r)
    ze=top_z(station)
    zz=ze+(1-t)*18*(1-r*r)+t*crown_at(216,r)+5*np.sin(pi*t)*(1-r**2)
    return v3(x+d*.56,y,zz+d*.83)
def cowl(y):
    return windscreen(y*fw/edge_width(880.),0,0)
def back_junction(p):return 1191+24*(np.abs(p)/760.)**5
def liftlight(s,h,d=0):
    t=np.asarray(h)/600; r=np.asarray(s)/760
    station=-2440+h
    zedge=top_z(station)
    foot=rear(s,back_junction(s))
    # Maintain the sweep around the lower corners while relaxing to roof curvature
    xf=foot[...,0]+2195.
    yf=foot[...,1]-r*703.
    zf=foot[...,2]-1215
    x=edge_x(station)+(1-t)*xf-71*t*(1-t)*(1-r*r)
    y=edge_width(station)*r+yf*np.maximum(0,1-t)**1.25
    z=zedge+zf*(1-t)+t*crown_at(-1840,r)
    return v3(x-d*.721,y,z+d*.694)
# Leading edge of the hood conforms to the grille and lamp upper contours.
ys=np.linspace(0,1120,1141)
p_from_y=PchipInterpolator(edge_width(3000-ys),ys)
hood_base=spl([(840,1159),(1067,1153),(1200,1143),(1400,1120),(1590,1093),(1770,1057),(1925,1019),(2040,984),(2120,949),(2170,919),(2200,891),(2240,838)])
# Two long folds run from the grille shoulders to the cowl. Both sides of
# each fold are part of one section, including the tangent run-out.
hood_inner=section([(-142,0),(-85,0),(-62,-.4),(-36,-1.6),(-22,-1.7),
                    (2,7.4),(13,10.7),(24,11),(91,11),(119,11)])
hood_outer=section([(-128,0),(-106,0),(-73,-.4),(-49,-2.1),(-31,-2),
                    (-7,5.2),(1,7.7),(9,8),(43,6.8),(89,1.3),
                    (141,-8.5),(177,-11),(242,-11)])
def hood_form(x,y):
    inner=np.abs(y)-(297-.113*(x-1067))
    outer=np.abs(y)-(483-.077*(x-1067))
    folds=hood_inner(np.clip(inner,-142,119))+hood_outer(np.clip(outer,-128,242))
    return hood_base(x)-.000058*y*y+folds*fade(942,1362,x)*fade(2190,1834,x)
# transfinite edge correction is local, so the centre panel can retain its crown
def bonnet(s,h,d=0):
    v=np.abs(s/773)
    t=h/1000
    p=p_from_y(np.abs(s))
    xf=xfront(3000-p)
    zf=hood_edge(p)
    xr=880+187*(1-v**2)
    zr=1135+18*(1-v**2)
    st=1880-1000*t
    x=mix(xf,xr,t)
    y=(s/773)*edge_width(st)
    # longitudinal blends
    z=hood_form(x,y)
    front_err=zf-hood_form(xf,s)
    rear_err=zr-hood_form(xr,v*edge_width(880.))
    z+=front_err*(1-t)**8+rear_err*t**5
    ex=mix(1875.3,880.,t)
    cal=hood_form(ex,edge_width(st))
    cal+=(hood_edge(1120.)-hood_form(1875.3,773.))*(1-t)**8+(1135-hood_form(880,edge_width(880.)))*t**5
    z+=(hood_h(st)-cal)*v**6
    return v3(x,y,z+d)
def sideglass(x,z,d=0):
    h=z-belt(x)
    y=817-.309*h-.000213*h*h-.0000035*x*x-2.1*ease(-730,-1630,x)
    return v3(x,y+d,z)
def contour_bridge(name,P,profiles,m,indices=None,step=8):
    q=segment(looped(outline(orient(P,1.))),step)[:-1]
    ta=unit(q-np.roll(q,1,axis=0));tb=unit(np.roll(q,-1,axis=0)-q)
    a=unit(ta+tb);out=np.column_stack((a[:,1],-a[:,0]))
    out=right_field(q,max(abs(w) for w,F,d in profiles))
    # The reveal necks down behind the triangular mirror sail.
    out*=1-.49*ease(607,712,q[:,0,None])
    rings=[fmap(F,q-out*w,d) for w,F,d in profiles]
    return grid(name,rings[:-1],m,True,True,True,mi=indices)
def build_greenhouse():
    with pair():
        contour_bridge('Daylight aperture • reveal',window,[
            (-1,hull,-4),(.6,hull,.24),(2.6,hull,1),(5,hull,1.6),
            (12,sideglass,11),(15,sideglass,9),(17,sideglass,5),(19,sideglass,2.5),
            (21,sideglass,1.6),(22,sideglass,-1),(22,sideglass,-11),(17,sideglass,-15.4),(1,hull,-17),(-1,hull,-4)
        ],[seal,black,ceramic],[0,0,1,1,1,1,0,0,0,0,0,2,0],6)
        bead('Daylight aperture • lower lip',sideglass,puff(window,-18),1.3,black,4.1,8)
        plate('Daylight aperture • bonded pad',sideglass,ring(puff(window,-10),15),ceramic,-4.9,2,.34,12,refine=5)
        # A continuous EPDM seal behind the leading corner of each mirror sail.
        pocket=puff(window.intersection(box(649,1080,738,1158)),3.8)
        plate('Sail panel • corner gasket',sideglass,pocket,seal,-9.4,6.2,.7,8)
        inner=puff(window,-20)
        bpath=path2([(-349,1110),(-366,1190),(-402,1402),(-431,1593)],44)
        cpath=path2([(-1346,1151),(-1326,1210),(-1250,1425),(-1204,1595)],43)
        dpath=path2([(-1021,1119),(-1005,1251),(-984,1443),(-958,1600)],40)
        btrim=stroke(bpath,67,cap='flat')
        ctrim=stroke(cpath,27,cap='flat')
        dtrim=stroke(dpath,17,cap='flat')
        sail=poly([(486,1076),(528,1220),(552,1290),(769,1116),(718,1043)],13)
        cutters=[btrim,ctrim,dtrim,sail]
        for nm,P,q in zip(['B post','C post','Division bar','Sail panel'],cutters,[bpath,cpath,None,None]):
            part=inner.intersection(P)
            plate(nm+' • inner rubber',sideglass,part,seal,.8,18,.9,14)
            part=inner.intersection(puff(P,-4.8))
            if q is not None:part=part.difference(stroke(q,2.3))
            plate(nm+' • gloss capping',sideglass,part,black,5.2,5,1.46,10)
            if q is not None:
                line(nm+' • shut seal',sideglass,A(q)[4:-5],1.4,deep,2,8)
        holes=inner.difference(unary_union(cutters))
        pcs=list(holes.geoms)
        for name,P in zip(['Front drop glass','Second row drop glass','Rear vent glass','Quarter glass'],sorted(pcs,key=lambda p:-p.centroid.x)):
            plate(name+' • ceramic edge',sideglass,ring(P,7),ceramic,-.4,3,.36,12,refine=7)
            plate(name,sideglass,puff(P,-5.9),door_glass if P.centroid.x> -366 else privacy,-.6,0,0,14,refine=6.3)
    # Windshield perimeter, frit and gasket
    W=box(-fw,0,fw,664)
    Wclear=poly([(-fw+31,51),(fw-31,51),(fw-27,633),(-fw+27,633)],[91,91,73,73],18)
    plate('Front screen • bonded perimeter',windscreen,W.difference(Wclear),ceramic,-.55,6,.9,9,refine=6)
    plate('Front screen • laminated',windscreen,puff(Wclear,1.45),wind,-.8,0,0,12,refine=6)
    plate('Front screen • rain sensor frit',windscreen,poly([(-78,639),(-57,577),(57,577),(78,639)],16),ceramic,-2.3,1,.4,11)
    bead('Front screen • seal',windscreen,puff(W,-3.2),3.4,seal,-.7,10)
    # rear cover glass
    W=box(-760,0,760,600)
    Wclear=poly([(-720,30),(720,30),(705,528),(-705,528)],[91,91,78,78],18)
    plate('Backlight • ceramic band',liftlight,W.difference(Wclear),ceramic,-1,5,.92,10)
    plate('Backlight • tempered',liftlight,puff(Wclear,1.35),privacy,-1.22,0,0,12,refine=7)
    bead('Backlight • bonded seal',liftlight,puff(W,-3),3.3,seal,-.6,9)
    for zz in span(62,434,14):
        line('Backlight • heater',liftlight,[(-699,zz),(699,zz)],.47,heater,-1.91,6,step=29)
    # upper structure
    u=span(-1839,216,155);v=span(-fw,fw,131)
    rt=np.column_stack((u,edge_width(u)))
    lip=np.column_stack((roof_x0(v),v))
    P=poly(np.vstack([rt,lip[::-1][1:-1],rt[::-1]*[1,-1]]))
    sky=rect(-575,0,1642,968,137)
    plate('Roof • perimeter & header',roof,P.difference(sky),paint,0,7,1.5,13,back=paint2,refine=7)
    seal_gap('Roof seam behind header',roof,sky,11,-3)
    plate('Moonroof • bonded surround',roof,ring(puff(sky,-1),16),black,1.6,9,1.4,12)
    bead('Moonroof • outer weather lip',roof,puff(sky,-3.5),2.5,seal,.2,9)
    clearp=puff(sky,-15.)
    for label,p in [('Sliding',box(-702,-600,330,600)),('Fixed',box(-1710,-600,-712,600))]:
        Q=clearp.intersection(p)
        plate('Moonroof • '+label+' frit',roof,ring(Q,24),ceramic,.34,4.2,1,14)
        plate('Moonroof • '+label+' pane',roof,puff(Q,-22.7),pano,.2,0,0,18)
    plate('Moonroof • joint',roof,rect(-707,0,13,944,2.5),seal,-1.5,8,.9,12)
    # longitudinal seam at the very edge of the bright rails
    with pair():
        q=np.column_stack((u,edge_width(u)))
        line('Roof channel',roof,q,2.9,seal,-2,10)
    # bonnet
    cap=box(-771.3,1.85,771.3,998.3)
    plate('Bonnet • pressed aluminium',bonnet,cap,paint,0,9,1.82,(6.4,8.2),back=paint2,refine=4.7,div=4)
    with pair():
        q=span(880,1880,151)
        sweep('Bonnet lateral gasket',hull(q,hood_h(q),-3.5)-[0,0,3.4],4.3,deep,10)
    line('Bonnet • cowl shadow',bonnet,[(-773,998.6),(773,998.6)],4.8,deep,-4.1,10)
    line('Bonnet • leading edge seal',bonnet,[(-773,1.25),(773,1.25)],3.85,seal,-3.9,10,step=4)
build_greenhouse()
log('Glazing and upper panels ready')

# NOSE
# Front fascia
upper_inlet=smoothpoly([(14,838),(22,862),(47,882),(89,896.5),(175,905.2),(286,904.6),(365,899.1),(416,881),(443,852),(442,818),(424,745),(401,680),(374,647),(337,632),(284,626),(163,625),(98,628),(53,643),(29,669),(17,713),(14,791)],215)
# full central aperture and swept outer air curtains
airtop=path2([(0,553),(154,554),(304,558),(411,567),(528,599)],65)
airout=rounded([(528,599),(589,548),(665,463),(661,442),(585,327),(545,318),(482,317),(434,306),(0,302)],[0,12,12,8,15,9,11,14,0],7)
air_ring=poly(np.vstack((airtop,airout[1:])))
air_ring=sym(air_ring)
curtain=poly([(660,349),(677,367),(758,470),(763,493),(757,629),(765,653),(849,663),(867,648),(884,599),(912,405),(899,371),(866,344),(687,341)],[9,10,12,11,13,10,14,9,14,18,11,14,9],9)
curtain=sh.affinity.translate(curtain,xoff=27,yoff=12)
def grface(p,z,d=0):
    return v3(2202+(.187*(899-z))+8*gauss(z-768,91)-.000153*p*p+d,.995*p,z)
def build_fascia():
    p=span(0,1120,221)
    shoulder=np.column_stack((p,hood_edge(p)-2.05))
    q=f_split.copy();q[:,0]=3000-q[:,0]
    low=path2([(1320,247),(1095,248),(1030,249),(953,252),(851,262),(738,276),(606,298),(539,310),(467,310),(416,293),(0,282)],94)
    face=poly(np.vstack((shoulder,[1104,922],q,[1540,670],low)))
    face=sym(face)
    cut=sym(puff(upper_inlet,3.8)).union(rect(0,821,93,300,25))
    seam=sym(stroke(q,1.7))
    fendercut=sym(local_front(arches[0]))
    face=face.difference(unary_union([box(-468,150,468,311.4),cut,sym(puff(hlens,1.2)),puff(air_ring,1.7),sym(puff(curtain,1.37)),seam,fendercut]))
    face=max(face.geoms,key=lambda p:p.area) if face.geom_type=='MultiPolygon' else face
    plate('Nose • sculpted fascia',front,face,paint,0,8,1.93,(8.1,6.1),back=paint2,refine=5.2,div=4)
    # dark recess around the two sections
    plate('Upper grille • inner mount',front,puff(cut,5.3).intersection(box(-550,525,550,865)),deep,-29,4,1,16)
    with pair():
        gap=stroke(q,6.5).difference(local_front(arch(hub,41))).difference(puff(hlens,-4))
        plate('Nose • wing joint',front,gap,deep,-4,0,0,20,refine=5)
        seal_gap('Headlight • gasket recess',front,hlens,9,-5)
        seal_gap('Upper grille • perimeter seat',front,upper_inlet,15,-11)
        sealplate=ring(puff(upper_inlet,9.3),18).intersection(box(22,580,298,664))
        plate('Upper grille • lower weather strip',grface,sealplate,seal,-1.55,12,.9,8)
        # lower folded return to undertray
    seal_gap('Apron joint',front,air_ring,9,-5)
    q=low[low[:,0]<1077]
    q=doubled(q[::-1])
    q=segment(q,11)
    p=fmap(front,q)
    a=sat((np.abs(q[:,0])-397)/213)
    # integrated splitter curves up under each outboard corner
    o1=p.copy();o1[:,0]-=13;o1[:,2]-=6
    o2=p.copy();o2[:,0]-=74;o2[:,2]-=15
    o3=p.copy();o3[:,0]-=106;o3[:,2]=np.minimum(p[:,2]-21,241)
    o3[:,1]*=.94
    # The outboard returns tuck inward longitudinally only beyond the wheel radius.
    for pts in (o1,o2,o3):
        pts[:,0]=np.maximum(pts[:,0],1875.+8*ease(705,860,np.abs(pts[:,1])))
    for verts in [p,o1,o2,o3]:
        verts[:,0]-=16*ease(500,435,np.abs(verts[:,1]))
    inds=np.tile((np.abs(q[:-1,0])<461).astype(int),3)
    mesh('Apron • folded corners',[p,o1,o2,o3],quads(4,len(p)),[paint,trim],inds,flip=True)
def build_grille():
    # moulded chrome surround with a rolled lip, a dark inner edge, and eight blades per bank
    with pair():
        bezel('Upper grille • rolled brightwork',grface,upper_inlet,[(0,-25),(0,-6),(.7,0),(2,2),(5,3.7),(12,6.2),(19,7.15),(23,6.15),(25.8,4.2),(27,-.4),(29,-9),(31,-30),(29,-53),(24,-76),(2,-76),(0,-25)],
            [chrome,steel,black,onyx],[2,1,0,0,0,0,0,0,0,0,1,2,2,3,3],4)
        plate('Upper grille • air valve bed',grface,puff(upper_inlet,-14),deep,-73,3,1,12)
        inner=puff(upper_inlet,-21)
        for zz in range(663,892,35):
            Q=inner.intersection(box(10,zz-1.25,469,zz+1.25))
            plate('Upper grille • vanes',grface,puff(puff(Q,-.87),.87),trim,-58,6,.32,7)
        blade_section=A([[-6,-46],[-7,-28],[-7.4,-7],[-7.2,-2],[-6.2,.1],[-3,.88],[1,.91],[4,.14],[5.7,-1.45],[6.25,-4],[5,-19],[3,-45]])
        for i,p in enumerate([60,103,147,191,236,282,329,377]):
            t=(p-60)/317.
            q=inner.intersection(LineString([(p-23*t,571),(p+6*t,938)]))
            ends=A(q.coords)
            z0,z1=min(ends[:,1])-4,max(ends[:,1])+3
            zz=span(z0,z1,36)[:,None]
            u=(zz-z0)/(z1-z0)
            pos=p-17*t*(1-u)+2.8*np.sin(pi*u)
            d=-4.5-12*ease(.839,1,u)-7*ease(.171,0,u)+2*np.sin(pi*u)
            pp=pos+blade_section[:,0]-(blade_section[:,1]/46)*4
            dd=d+blade_section[:,1]
            xyz=grface(pp,zz,dd)
            # individual rings of faces across the height
            idx=np.tile([0,0,1,2,2,2,2,1,1,0,0,0],len(zz)-1)
            loftcap('Upper grille • fin %02d'%(i+1),xyz,[black,steel,chrome],idx)
    plate('Upper grille • centre join',grface,poly([(-31,854),(-8,850),(8,850),(31,854),(31,683),(0,666),(-31,683)],8),steel,1.1,39,2.35,5.5)
    plate('Upper grille • centre sensor strip',grface,rect(0,762,22,137,8),black,3,3,1.6,6)
def build_lower_intakes():
    # Double chamfered mouth, broad main beam and two deep splitter pockets
    bezel('Lower intake • rim',front,air_ring,[(0,-9),(0,-2),(1.8,.14),(5,.72),(7,-1),(12,-15),(16,-49),(15,-62),(4,-65),(0,-57),(0,-9)],[black,trim,deep],[1,0,0,0,1,1,2,2,2,2],5)
    plate('Lower intake • radiator shadow',front,puff(air_ring,-4),deep,-76,6,.8,16)
    chin=poly([(0,551),(308,557),(419,566),(523,595),(474,465),(0,461)],[0,31,21,7,5,0])
    plate('Lower intake • armature',front,sym(chin),trim,-2.8,33,2.35,10)
    grille=poly([(-471,465),(471,465),(422,320),(-422,320)],18)
    for n,z in enumerate([351,392,431]):
        P=grille.intersection(box(-600,z-3,600,z+3))
        plate('Lower intake • blade %d'%(n+1),front,P,onyx,-28,37,1.35,12)
        plate('Lower intake • polished leading edge',front,P.intersection(box(-600,z,600,z+2)),gun,-27.1,2,.54,11)
    for p in range(-399,400,88):
        Q=grille.intersection(poly([(p-3.6,325),(p+3.6,325),(p+17,466),(p+10,466)]))
        plate('Lower intake • radial strut',front,Q,trim,-38,28,.88,12)
    # central radar puck and chamfered shell
    radar=poly([(-82,447),(65,447),(88,412),(88,354),(68,332),(-68,332),(-86,354),(-90,421)],11)
    plate('Distance radar • support',front,radar,black,-19,47,4,8)
    plate('Distance radar • radome',front,puff(radar,-15),onyx,-13,16,3.3,7)
    bead('Distance radar • rolled seal',front,puff(radar,-13.5),1,trim,-14.6,8)
    sill=poly([(-488,326),(488,326),(454,276),(399,250),(-399,250),(-454,276)],8)
    plate('Splitter • central blade',front,sill,trim,3.65,74,2.9,12)
    plate('Splitter • satin edge',front,poly([(-451,324),(451,324),(432,310),(-432,310)],5),onyx,4.7,7,1.25,9)
    with pair():
        gusset=poly([(525,594),(579,550),(657,466),(649,439),(583,334),(556,323),(450,318),(437,330),(476,456)], [7,14,12,8,12,12,8,4,8])
        pocket=poly([(604,470),(646,462),(641,436),(577,341),(519,338),(526,368),(568,448)],11)
        plate('Splitter • flying buttress',front,gusset.difference(pocket),trim,-2,49,1.5,8.5)
        bezel('Splitter • side duct',front,pocket,[(0,-1),(2,-2),(11,-18),(16,-46),(17,-61)],[onyx,trim,deep],[0,0,1,2],6)
        plate('Splitter • duct chamber',front,puff(pocket,-7),deep,-46,6,1,10)
        q=path2([(525,593),(497,515),(471,429),(434,322)],31)
        line('Splitter • turn vane',front,q,3,black,.24,9)
        # outer corners pull away at the vertical vent and meet an inset set of vanes
        bezel('Air curtain • return',front,curtain,[(-3.12,-16),(-2.44,-6),(-1.66,-1),(2,1),(4,.8),(7,-1.7),(11,-6),(16,-17),(21,-40),(19,-62),(6,-62),(-3.12,-16)],[black,onyx,trim],[2,0,0,0,0,0,0,1,2,2,2],4.7)
        plate('Air curtain • lip seal',front,ring(puff(curtain,5),10),seal,-3.9,7,.9,8)
        plate('Air curtain • dark well',front,puff(curtain,-7),deep,-57,5,1,9)
        inside=puff(curtain,-10)
        for i,z in enumerate([375,414,459,505]):
            Q=inside.intersection(box(611,z-5,974,z+4))
            plate('Air curtain • horizontal louvre',front,Q,black,-13,37,1.1,7)
            plate('Air curtain • polished return',front,Q.intersection(box(620,z+.5,980,z+3)),gun,-12.4,2,.47,7)
        tab=poly(A([(755,640),(785,650),(847,655),(865,629),(837,618),(819,555),(821,516),(804,488),(775,479),(759,495)])+[27,12],11).intersection(inside)
        plate('Air curtain • sensor housing',front,tab,trim,-6,33,1.9,7)
        plate('Air curtain • cap',front,poly(A([(769,634),(845,647),(857,634),(818,617),(776,616)])+[27,12],6),onyx,-1,19,1.6,6)
        # guard at bottom of wheel
        flap=poly([(657,258),(866,258),(866,225),(859,204),(721,204),(692,213)],10)
        ff=plane([1900,0,0],[0,1,0],[0,0,1],[1,0,0])
        plate('Front • wheelhouse deflector',ff,flap,trim,14,15,2.6,9)
        plate('Front • wheelhouse deflector • stiffener',ff,rect(804,233,103,26,11),seal,15.9,5,1.2,9)
build_fascia()
build_grille()
build_lower_intakes()
log('Nose and grille ready')

# Micro-optics: the outer lens floats over a sealed black bowl. Optical ribs and
# lenses are geometry so the shape survives renderers without procedural maps.
glint=mat('Optics • mirrored edges',(.275,.287,.31),.82,.16,.28,.07)
darkglass=mat('Optics • deep blue',(.011,.018,.026),.64,.091,.35,.052)
irid=mat('Optics • violet coating',(.066,.094,.147),.77,.105,.56,.06)
gold=mat('Optics • amber edge',(.24,.107,.021),.75,.172,.51,.105)
pearl=mat('Optics • silver scattering',(.276,.296,.324),.54,.222,.36,.094,emit=.018)
prism=mat('Optics • facet',(.65,.664,.693),.72,.15,.57,.087,emit=.025)
lens_cap=mat('Optics • sealed lens',(.016,.021,.03),.16,.076,.32,.065,.54,alpha=.128)
def guide_ribs(name,F,q,width,depth,mats,pitch=2.4,rows=4,height=.48):
    # stamped pyramidal retroreflectors along a bent diffuser
    s=np.hstack(([0.],np.cumsum(np.linalg.norm(np.diff(q,axis=0),axis=1))))
    total=s[-1];nc=max(4,round(total/pitch))
    curve=CubicSpline(s,A(q))
    t=span(.06,total-.06,nc+1)
    dir=flowdir(curve(t),width*.57,False);norm=np.column_stack((-dir[:,1],dir[:,0]))
    co=curve(t)[:,None,:]+norm[:,None,:]*span(-width/2,width/2,rows+1)[None,:,None]
    base=co.reshape(-1,2)
    ids=quads(nc+1,rows+1)
    centers=base[ids].mean(axis=1)
    nbase=len(base)
    verts=np.vstack((fmap(F,base,depth),fmap(F,centers,depth+height)))
    fs=[];mi=[]
    for k in range(4):
        fs.append(np.column_stack((ids[:,k],ids[:,(k+1)%4],np.arange(len(ids))+nbase)))
        mi.extend([k%len(mats)]*len(ids))
    _,_,_,sg=frame(F,base[::9,0],base[::9,1],depth)
    return mesh(name,verts,np.vstack(fs),mats,mi,smooth=False,flip=sg>0)
def facet_field(name,F,P,d,pitch,rise,mats):
    # Square-cut reflex units in staggered rows. Retain the actual serrations in GLB.
    if P.is_empty:return
    x0,y0,x1,y1=P.bounds
    xx,yy=np.meshgrid(np.arange(x0,x1,pitch),np.arange(y0,y1,pitch))
    xx[::2]+=pitch*.5
    keep=sh.contains_xy(puff(P,-pitch*.55),xx,yy)
    q=np.column_stack((xx[keep],yy[keep]))
    if not len(q):return
    lo=(q[:,None,:]+pitch*.488*A([[-1,-1],[1,-1],[1,1],[-1,1]])).reshape(-1,2)
    high=fmap(F,q,d+rise)
    low=fmap(F,lo,d)
    low=low.reshape(len(q),4,3)
    pts=np.concatenate((low,high[:,None,:]),axis=1)
    idx=np.arange(len(q))[:,None,None]*5+A([[0,1,4],[1,2,4],[2,3,4],[3,0,4]])[None,:,:]
    _,_,_,sg=frame(F,q[:,0],q[:,1],d)
    mesh(name,pts,idx.reshape(-1,3).astype(np.int32),mats,np.tile(np.arange(4),len(q)),flip=sg<0,smooth=False)
def strip_ribbon(name,F,q,profiles,mats,ids):
    u=flowdir(q,max(abs(p) for p,_ in profiles),False)
    n=np.column_stack((-u[:,1],u[:,0]))
    P=[fmap(F,q+n*r,d) for r,d in profiles]
    _,_,_,sg=frame(F,q[:,0],q[:,1],profiles[0][1])
    grid(name,P,mats,False,False,sg<0,mi=ids)
def lampseat(p,z,d):
    return front(p,z,d)
def hglass(p,z,d):
    return lampseat(p,z,d+1.2+4.6*gauss(z-858,69)*gauss(p-797,349))
def lamp_in(p,z,d):
    # optical parts lie in a less inclined tray under the raked cover
    q=p+ease(519,901,p)*.43*(z-844)
    return front(q,z,d)
def build_projector(num,p,z):
    # projector cases, inner aperture, stepped optical coating and convex element
    ctr=lamp_in(p,z,-54)
    th=radians(9.5 if num==1 else 34)
    f=A([cos(th),sin(th),0]);r=A([-sin(th),cos(th),0]);t=A([0,0,1])
    P=plane(ctr,r,t,f)
    label='Headlamp • projector '+str(num)
    surround=rect(0,0,89,66,17)
    inside=rect(0,0,73,56,15)
    plate(label+' barrel',P,surround,black,4,48,4,5)
    bezel(label+' bezel',P,inside,[(0,2),(-3,5),(-3,9),(-2.4,11.2),(-.6,12.1),(1.9,12.3),(4.6,11.3),(5.6,9.7),(6.7,5.7),(6.9,1.7)],[black,gun,steel],[0,0,1,2,1,0,0,1,1],3)
    plate(label+' • mask',P,puff(inside,-5.2),deep,4.55,2,.6,6)
    eye=oval(0,0,24.8,21.7,66,k=2.51)
    bezel(label+' reflector',P,eye,[(0,4.1),(-.5,6),(.3,7.7),(1,9.3),(1.5,9.35),(2,8.6),(3.5,5.6)],[darkglass,irid,glint],[0,2,1,2,1,0],2.2)
    plate(label+' • black backing',P,puff(eye,-1.4),darkglass,6.35,2,.75,4)
    rr=oval(.2,-.2,20.9,18.8,70,2.25)
    plate(label+' • lens stop',P,rr,irid,6.54,1,.25,4)
    plate(label+' • aperture',P,puff(rr,-1.17),deep,6.94,1,.25,4)
    for j in [-1,1]:
        ref=poly([(-20,j*4),(21,j*4.5),(20,j*8),(-20,j*7)],.5).intersection(rr)
        plate(label+' • dichroic stripe',P,ref,irid if j>0 else darkglass,7.2,.45,.22,4)
    # optical layers
    bulbs(label+' • convex glass',ctr+f*8.75,[23.5,20.46,11.6],crystal,54,22,[r,t,f])
    for j in [-1,1]:
        a=span(-.68,.49,23)
        line(label+' • coating glint',P,np.column_stack((21.45*j*np.cos(a),18*np.sin(a))),.41,irid if j>0 else gold,12.6,6)
    bulbs(label+' • cathode',ctr+f*7.6,[6.8,6.8,1.2],gun,24,9,[r,t,f])
def build_headlights():
    with pair():
        bezel('Headlamp • enclosure',lampseat,hlens,[(-.2,-15),(-.2,-.6),(1,1),(3.1,1.8),(6,.95),(9,-1),(10.5,-4.8),(12.8,-14),(19,-32),(20,-60),(16,-93),(5,-90),(-.2,-15)],[black,gun,seal,optics],[2,0,0,0,0,1,0,3,0,0,2,2],4)
        plate('Headlamp • inner housing',lampseat,puff(hlens,-7),black,-90,6,1.6,8.2)
        plate('Headlamp • clear cover',hglass,puff(hlens,-3.5),lens_cap,0,0,0,5)
        bead('Headlamp • lens weld',lampseat,puff(hlens,-8.7),1.1,gun,-1.15,9,step=4)
        body=puff(hlens,-15)
        upper=body.intersection(poly([(483,848),(570,849),(721,877),(926,891),(1125,905),(1246,918),(1250,1024),(482,1026)]))
        plate('Headlamp • brow',lampseat,upper,optics,-23,46,1.24,6)
        q=span(528,1120,97)
        line('Headlamp • bright eyebrow',lampseat,np.column_stack((q,hood_edge(q)-24)),2.45,glint,-10,10,step=5)
        line('Headlamp • eyebrow flute',lampseat,np.column_stack((q,hood_edge(q)-28.6)),1.12,steel,-11,8,step=5)
        sideflash=poly([(974,928),(1136,942),(1181,936),(1212,918),(1205,903),(1040,889)], [7,13,7,9,8,6])
        sideflash=sideflash.intersection(body)
        plate('Headlamp • outboard turn reflector',lampseat,sideflash,glint,-14,22,2.5,5)
        plate('Headlamp • turn lens',lampseat,puff(sideflash,-6),gun,-12.4,6,.82,4)
        Q=puff(sideflash,-8)
        ribs=[Q.intersection(poly([(k,872),(k+2.9,872),(k-18,954),(k-20.9,954)])) for k in np.arange(1000,1236,5.7)]
        bulk('Headlamp • outboard flutes',lampseat,[puff(puff(q,-.64),.64) for q in ribs],glint,-11.55,1.12,.21,7)
        # upper and inner reflector elements
        q=poly([(503,841),(539,858),(616,872),(591,846),(516,834)],5).intersection(body)
        plate('Headlamp • inboard signal',lampseat,q,steel,-19,22,1.9,5)
        zlow=poly([(505,829),(566,835),(586,805),(545,796)],3)
        plate('Headlamp • inner louvre bed',lampseat,zlow,optics,-30,22,1.8,5)
        for i in range(12):
            z=800+i*2.7
            Q=zlow.intersection(poly([(500,z),(590,z+4),(590,z+5.1),(500,z+1.1)]))
            if Q.area>1:plate('Headlamp • inboard striation',lampseat,puff(puff(Q,-.394),.394),gun,-28,2,.19,7)
        # bottom shelf and dark partitions
        q=poly([(531,783),(685,786),(918,798),(991,805),(1011,818),(976,825),(543,800)],9).intersection(body)
        plate('Headlamp • lower shelf',lampseat,q,onyx,-42,46,1.7,6)
        for k in [0,1]:
            p=758+227*k
            shroud=poly([(p-25,814+8*k),(p+9,818+8*k),(p+76,872+10*k),(p+44,877+10*k)],4)
            plate('Headlamp • divider',lamp_in,shroud,gun,-37,40,1.8,5)
            for j in range(5):
                zz=822+j*9+10*k
                q=poly([(p+14+j*7,zz),(p+39+j*7,zz+2),(p+38+j*7,zz+4),(p+12+j*7,zz+2)])
                plate('Headlamp • partition rib',lamp_in,q,onyx,-33,16,.54,7)
        build_projector(1,643,843)
        build_projector(2,865,853)
        # twin hooked DRLs: extruded reflectors, return edges and prismatic faces
        for i,q in enumerate([[(534,799),(681,802),(708,803),(727,811),(763,857),(731,886)],[(755,806),(875,810),(902,814),(922,827),(992,881),(949,913)]]):
            name='Headlamp • guide '+str(i+1)
            q=rounded_open(q,[0,9,12,11,4,0],9)
            q=segment(q,3.1)
            prof=[(-9,-29),(-9.3,-18),(-8.4,-13.4),(-7.5,-12),(-6.2,-11.35),(6.2,-11.35),(7.3,-12),(8.1,-13.4),(8.7,-19),(8.5,-31)]
            strip_ribbon(name+' • carrier',lamp_in,q,prof,[optics,glint,steel,pearl],[0,1,2,1,3,2,1,2,0])
            guide_ribs(name+' • prisms',lamp_in,q,11.7,-11.23,[pearl,prism,diffuse,alu],2.34,5,.52)
            strip_ribbon(name+' • clear surround',lamp_in,q,[(-7.4,-14.4),(-7,-10.45),(-5.8,-9.76),(5.4,-9.76),(6.7,-10.1),(7.3,-12.4)],[clear,prism],[0,1,0,1,0])
            for end in [q[0],q[-1]]:
                plate(name+' • polished terminal',lamp_in,oval(*end,5.75,6,22),glint,-11.4,17,.9,5.8)
            link=poly([(q[-9,0]+4,q[-9,1]-4),(q[-9,0]+91,q[-9,1]+2),(q[-9,0]+94,q[-9,1]+6),(q[-9,0],q[-9,1]+3)],2)
            plate(name+' • chrome link',lamp_in,link,steel,-18.4,14,1.1,5)
def rounded_open(q,r,n=8):
    p=A(q);out=[p[0]]
    for i in range(1,len(p)-1):
        a,b,c=p[i-1:i+2];w=r if np.isscalar(r) else r[i]
        e=b+unit(a-b)*min(w,np.linalg.norm(a-b)*.47)
        f=b+unit(c-b)*min(w,np.linalg.norm(c-b)*.47)
        out.extend(bez([e,b,f],n))
    return np.vstack([out,p[-1]])
build_headlights()
log('Headlights ready')

# AFT
# Rear clamshell, flush license pocket, bumper cover, diffuser and exhausts
# The outer pressing stays wide. Inside it, recess the 12 × 6 inch SF plate
# and keep its two captive screws behind the runtime plate and holder.
plate_open=rect(0,933,326,184,12)
rear_slot=poly([(891,839),(901,861),(933,862),(946,853),(945,797),
                (930,731),(913,664),(914,623),(904,613),(853,632),
                (841,649),(863,740)], [12,14,10,11,25,29,24,10,7,14,12,27],8)
hatch_path=path2([(0,626),(275,627),(498,630),(562,634),(609,651),(652,691),(665,710),(670,755),(680,845),(682,910)],97)
# sculpted diffuser upper sweep and reflector pockets
diff_t=rounded_open([(0,463),(352,465),(398,471),(471,530),(503,539),(734,538),(788,530),(846,507),(875,485),(899,445),(910,373),(890,330),(843,292),(751,257),(473,253),(0,253)], [0,18,16,16,14,35,15,14,11,10,24,19,21,23,16,0],10)
valance=sym(poly(diff_t))
reflector=poly([(526,511),(545,536),(732,535),(771,528),(807,512)], [3,4,10,13,6],7)
outlet=poly([(493,298),(516,367),(545,389),(686,389),(733,375),(769,314),(759,294),(737,286),(518,285)], [10,12,13,18,13,10,14,12,13],11)
exhaust_hole=poly([(458,283),(489,388),(529,417),(705,418),(760,395),(799,327),(797,275),(739,261),(505,266)],[15,13,22,29,22,19,13,21,16],9)
outlet=sh.affinity.scale(outlet,xfact=.706,yfact=.933,origin=(610,332))
outlet=sh.affinity.affine_transform(outlet,[1,-.232,0,1,77.1,0])
exhaust_hole=sh.affinity.scale(exhaust_hole,xfact=.803,yfact=.99,origin=(610,332))
exhaust_hole=sh.affinity.affine_transform(exhaust_hole,[1,-.169,0,1,56.12,0])
def lower_rear(p,z,d=0):
    # Smooth central band, full volumes wrapping each corner
    pp=np.abs(p)
    dd=-9*gauss(z-413,49)*ease(566,320,pp)
    dd-=13*ease(715,859,pp)*ease(490,320,z)
    return rear(p,z,d+dd)
def build_tail():
    # The gate and cover have independent folded edges
    p=span(0,760,124)
    upper=np.column_stack((p,back_junction(p)-1.4))
    split=r_split.copy();split[:,0]+=3200
    base=path2([(1640,273),(1350,249),(1285,251),(1200,257),(1110,270),(979,285),(866,286),(779,276),(658,278),(399,277),(0,269)],95)
    body=sym(poly(np.vstack((upper,[760,1111],[870,1006],split,[1600,634],base))))
    gateside=np.vstack((hatch_path,[687,1076],[704,1086],[760,1139.5],[760,1216]))
    cutgate=sym(stroke(gateside,2.14).union(stroke([(760,1142),(760,1216)],3.34)))
    slot=puff(rear_slot,1.2)
    lamps=sym(puff(tlens,1.55))
    val=puff(valance,1.4)
    rim=body.difference(unary_union([lamps,cutgate,sym(stroke(split,1.8)),sym(rear_station(arches[1])),sym(slot),val,plate_open]))
    parts=list(rim.geoms) if rim.geom_type=='MultiPolygon' else [rim]
    for P in parts:
        if P.area<166:continue
        name='Liftgate • aluminium skin' if P.centroid.y>780 and abs(P.centroid.x)<400 else 'Rear bumper • colour apron'
        log(name,round(P.area),np.round(P.bounds))
        plate(name,rear,P,paint,0,7.4,1.66,(6.46,3.52),edge=paint2,back=paint2,refine=3.36,div=4)
    plate('Liftgate • deep shut',rear,sym(stroke(gateside,7.7)).difference(sym(puff(tlens,-1.2))),deep,-6,2,.6,12,refine=6)
    plate('Liftgate • upper shut',rear,stroke(doubled(upper),4.2),seal,-3.8,3,.86,10)
    with pair():
        line('Liftgate • upper side reveal',rear,[(759,1140),(759,1216)],1.78,deep,-2.4,9,step=3)
        seal_gap('Tail lamp • gasket',rear,tlens,11,-4.3)
        gap=stroke(split,6.7).difference(rear_station(arch(-hub,41))).difference(puff(tlens,-2))
        plate('Rear bumper • flank joint',rear,gap,deep,-4,0,0,13)
        bezel('Rear bumper • air outlet',rear,rear_slot,[(-.6,-13),(-.8,-5),(0,-1),(2.4,-1),(5,-3.6),(7,-22),(10,-44),(0,-44),(-.6,-13)],[seal,black,trim],[0,1,1,1,1,2,2,2],5)
        plate('Rear bumper • outlet depth',rear,puff(rear_slot,-3),deep,-42,7,1,9)
        inner=puff(rear_slot,-5)
        for z in [673,739,799]:
            P=inner.intersection(box(840,z-3,980,z+3))
            plate('Rear bumper • outlet vane',rear,P,black,-15,27,1.4,6)
            plate('Rear bumper • vane return',rear,P.intersection(box(840,z+.02,980,z+2)),gun,-14.32,2,.58,5)
    # Blank recessed plate pad and two captive fasteners
    bezel('Liftgate • plate recess',rear,plate_open,[(0,-7),(-1,-3),(-1,-.25),(0,.2),(1.5,-.4),(3.8,-3.5),(4.8,-8),(6.5,-10),(10,-10.5)],[paint,paint2],[1,0,0,0,0,0,1,0],5)
    plate('Liftgate • license back',rear,puff(plate_open,-5.9),paint,-10.4,6,.84,9)
    with pair():
        p=oval(89,991,7.1,7.3,28)
        plate('Liftgate • screw seat',rear,p,paint2,-7.5,4,.78,5)
        plate('Liftgate • screw well',rear,puff(p,-2.2),gun,-6.85,2,.47,4)
        plate('Liftgate • mounting screw',rear,oval(89,991,2.96,2.96,6),steel,-6.36,2,.25,5)
    # hidden release and reversing lens under lip
    P=plane((-2346,0,1036.4),(0,1,0),(1,0,0),(0,0,-1))
    plate('Liftgate • release pocket',P,rect(0,4,163,25,8),seal,1.85,7,1.54,8)
    for s in [-1,1]:plate('Liftgate • number lamp',P,rect(s*55,6,32,12,4),diffuse,2.33,3,.9,6)
    bulbs('Liftgate • rear camera',(-2356,0,1035),(8,12,7),black,28,14)
    bulbs('Liftgate • camera lens',(-2362,0,1034),(3.6,6.5,5.9),irid,28,14)
    # folded edge at lower outboard corners
    q=base[(base[:,0]<1290)&(base[:,0]>794)]
    q=segment(q,9)
    p=fmap(rear,q)
    o1=p.copy();o1[:,0]+=17;o1[:,1]-=6;o1[:,2]-=5
    o2=p.copy();o2[:,0]+=66;o2[:,1]-=38;o2[:,2]-=8
    o3=p.copy();o3[:,0]+=87;o3[:,1]-=83;o3[:,2]=p[:,2]+1.5
    for pts in (o1,o2,o3):pts[:,0]=np.minimum(pts[:,0],-1877.)
    with pair():grid('Rear apron • return',[p,o1,o2,o3],[paint,trim],mi=[0,0,1],flip=True)
def build_diffuser():
    seal_gap('Valance • assembly joint',rear,valance,9,-6)
    main=valance.difference(sym(exhaust_hole)).difference(sym(reflector))
    plate('Valance • carbon black',lower_rear,main,trim,-1.5,21,2.5,(9.4,7.1),refine=5)
    with pair():
        # gloss capping on the raised ends
        ledge=poly([(428,470),(490,507),(552,517),(811,516),(881,474),(838,446),(510,450)],[6,14,16,15,11,12,29]).intersection(puff(valance,-4)).difference(puff(reflector,2))
        plate('Valance • winglet',lower_rear,ledge,onyx,2.3,11,1.88,8)
        # prismatic return reflector
        plate('Valance • reflector seal',lower_rear,puff(reflector,1.6),black,-2,13,1.4,6)
        plate('Valance • red reflector',lower_rear,puff(reflector,-1.6),red,.36,11,1.37,5)
        q=A([[553,522.2],[707,522],[757,520]])
        guide_ribs('Valance • reflex cells',lower_rear,q,12.6,.61,[ruby,oxblood,red,red],3.6,4,.46)
        # cradles for the two polished exhaust finishers
        plate('Valance • exhaust cove',lower_rear,puff(exhaust_hole,1.7),deep,-27,14,1,9)
        bezel('Valance • exhaust lip',lower_rear,exhaust_hole,[(-1.3,-13),(-.6,-2),(.7,-.3),(4,1.1),(11,1.9),(18,-2),(23,-8),(28,-16),(29,-31),(24,-39),(0,-39),(-1.3,-13)],[trim,black,onyx],[0,0,0,2,2,1,1,1,0,0,0],5)
        # tip axis is nearly horizontal, rolled stainless edge and recessed sleeve
        def exhaust(p,z,d=0):return v3(-2391.5+(p-611)*.201-(z-330)*.11-d,p-6,z+1.5)
        bezel('Exhaust • double wall',exhaust,outlet,[(-4,-138),(-3,-23),(-2,-5),(-1,-1),(1.2,1.2),(3.7,2.5),(5.5,2.1),(6.9,.85),(8,-2),(9,-10),(10,-38),(13,-88),(14,-163),(-1,-163),(-4,-138)],[gun,steel,chrome,trim,deep],[0,1,1,2,2,2,2,2,1,0,3,4,4,4],3.7)
        plate('Exhaust • black throat',exhaust,puff(outlet,-5),deep,-151,7,.92,13)
        bezel('Exhaust • inner sleeve',exhaust,puff(outlet,-13),[(0,-145),(1,-73),(2,-66),(3,-65),(5,-66),(7,-121)],[deep,gun,trim],[0,2,1,2,0],5)
    apron=poly([(-461,289),(-414,377),(-383,394),(383,394),(414,377),(461,289),(417,259),(-417,259)],[17,31,14,14,31,17,15,15])
    plate('Diffuser • insert',lower_rear,apron,seal,3.4,15,2.5,9)
    with pair():
        plate('Diffuser • side cove',lower_rear,poly([(176,279),(192,359),(370,361),(403,338),(429,282)],10),trim,4.4,6,1.8,9)
        for i,p in enumerate([148,364]):
            q=poly([(p-8,267),(p-2,362),(p+9,362),(p+15,264)],4.4)
            plate('Diffuser • vertical strake',lower_rear,q,trim,12,19,2.6,8)
    plate('Diffuser • centre',lower_rear,poly([(-140,278),(-130,357),(130,357),(140,278)],7),trim,4.8,6,2,10)
    # quiet underfloor barrel visible under the rear bumper
    bulbs('Aft silencer',(-2082,0,298),(202,518,68),onyx,64,28)
    sw=plane((-2162,0,0),(0,1,0),(0,0,1),(-1,0,0))
    plate('Aft silencer • shield',sw,rect(0,287,768,114,47),trim,77,92,13,21)
build_tail()
build_diffuser()
log('Liftgate and diffuser ready')

# Three dimensional light-guides and fluted dual-colour rear lamps
red_fac=mat('Ruby facets',(.304,.0022,.0059),.53,.229,.48,.106,emit=.104)
red_dark=mat('Garnet enamel',(.086,.0013,.0035),.47,.195,.72,.09)
red_bright=mat('Polished ruby',(.55,.001,.006),.46,.135,.67,.073,emit=.175)
red_clear=mat('Tinted rear optics',(.043,.004,.008),.27,.091,.22,.068,alpha=.134)
smoked=mat('Reverse light • prisms',(.125,.122,.124),.64,.164,.5,.081)
def tlamp(p,z,d=0):
    # A shallow uniform crown keeps both brake bars in the same optical plane.
    crown=3.5+1.7*gauss(z-1008,129)
    xyz=rear(p,z,d+crown)
    xyz[...,0]-=plate_recess(np.abs(p),z)
    return xyz
def light_ribbon(name,F,q,w,d,edge=oxblood,mid=red,core=red_fac):
    prof=[(-w-4,d-7),(-w-3,d-2),(-w-2.6,d),(-w-1,d+1),(-w,d+1.6),(w,d+1.6),(w+1,d+1),(w+2.6,d),(w+3,d-2),(w+4,d-7)]
    strip_ribbon(name+' • surround',F,q,prof,[edge,mid,ruby,core],[0,0,1,2,3,2,1,0,0])
    guide_ribs(name+' • cells',F,q,1.78*w,d+1.74,[red_fac,red_bright,red_dark,ruby],2.14,6,.57)
    strip_ribbon(name+' • return',F,q,[(-w-1,d+1),(-w+.1,d+2.5),(-w+1.1,d+2.6),(w-1,d+2.6),(w-.1,d+2.5),(w+1,d+1)],[red_bright,red_clear],[0,0,1,0,0])
def tail_lighting():
    with pair():
        # divide the assemblies at the operating seam
        q=path2([(680,875),(682,911),(684,1017),(687,1065),(688,1083),(708,1109),(747,1132),(783,1165)],100)
        inmask=poly(np.vstack(([120,875],q,[120,1165])))
        seam=stroke(q,2.85)
        inside=tlens.intersection(inmask).difference(seam)
        outside=tlens.difference(inmask.union(seam))
        plate('Tail lamp • liftgate split',rear,puff(seam,3).intersection(puff(tlens,2)),deep,-2,6,1,9)
        for label,p in [('inner',inside),('outer',outside)]:
            name='Tail lamp • '+label
            p=puff(puff(p,-2.45),2.45).simplify(.045,preserve_topology=True)
            bezel(name+' shell',tlamp,p,[(-.15,-17),(0,-4),(.73,-.77),(2,.24),(4,.67),(6,.43),(8,-.76),(10,-3.7),(12,-19),(11,-39),(2,-42),(-.15,-17)],[black,optics,seal],[2,0,0,1,1,0,0,0,0,2,2],4.5)
            def bed(p,z,d=0):return tlamp(p,z,d-16*fade(974,1104,p))
            plate(name+' • reflector bed',bed,puff(p,-3.8),black,-20,21,1.5,7)
            plate(name+' • cover',tlamp,puff(p,-3.75),lens_cap,1.22,0,0,5.2)
            bead(name+' • bonded edge',tlamp,puff(puff(p,-8.15),1.69).simplify(.012),.82,black,-.3,8,step=4)
        # Four long, tapering signatures on the inboard tailgate piece
        upper=poly([(353,1030),(659,1067),(677,1068),(678,1026),(371,1008)],4)
        lower=poly([(382,990),(677,995),(678,953),(570,951),(411,949)],3)
        bar=poly([(369,1007),(675,1024),(676,992),(383,991)],3)
        for name,Q in [('upper',upper),('lower',lower)]:
            plate('Tail lamp • '+name+' channel',tlamp,Q,oxblood,-9,16,1.7,6)
            R=puff(Q,-5.3)
            plate('Tail lamp • '+name+' lightbar',tlamp,R,red_dark,-7.2,8,1.15,5)
            if name=='upper': path=path2([(380,1020),(510,1032),(661,1040),(675,1041)],48)
            else:path=path2([(409,971),(512,972),(650,975),(674,975)],48)
            light_ribbon('Tail lamp • '+name+' prism',tlamp,path,4.1 if name=='upper' else 5.55,-6.26)
        plate('Tail lamp • inner turn strip casing',tlamp,bar,gun,-8.15,15,1.05,6)
        plate('Tail lamp • inner turn strip',tlamp,puff(bar,-4.74),glint,-6.35,7,1.22,4)
        guide_ribs('Tail lamp • turn prism',tlamp,path2([(389,999),(504,1002),(669,1008)],42),7.7,-5.7,[steel,gun,glint,smoked],2.3,3,.46)
        # Straight runs and short radii. The outer upright stays inboard of
        # the lens fold, square to the upper and lower tailgate light bars.
        crown=rounded([(694,1042),(714,1044),(834,1111),(941,1055),
                       (936,950),(816,950),(715,973),(693,975)],
                      [0,10,27,26,31,26,10,0],14)
        crown=segment(crown,4.4)
        Q=stroke(crown,22.4,cap='flat')
        plate('Tail lamp • dark ruby border',tlamp,Q,red_dark,-10.3,15,2.1,7)
        light_ribbon('Tail lamp • hook',tlamp,crown,8.66,-4.9)
        # moulded dark cladding outside the signature
        prism_outer=poly([(699,1018),(741,1027),(818,1075),(902,1037),(902,975),(825,975),(770,987),(700,991)],[3,8,7,12,14,7,8,3])
        plate('Tail lamp • signal well',tlamp,prism_outer,glint,-11.6,14,2.1,4.8)
        for j in range(8):
            Q=puff(puff(prism_outer,-5.36-j*2.26),1.96).simplify(.033)
            if Q.is_empty:continue
            if Q.geom_type!='Polygon': Q=max(Q.geoms,key=lambda a:a.area)
            bead('Tail lamp • Fresnel return',tlamp,Q,.73,alu,-10.7+j*.26,7,step=4)
        outer_bar=poly([(691,1023),(865,1024),(863,994),(691,992)],4.3)
        plate('Tail lamp • outer signal frame',tlamp,puff(outer_bar,3.6),black,-6.63,14,1.58,6)
        plate('Tail lamp • outer turn lens',tlamp,puff(outer_bar,-5),glint,-4.35,7,1,4.7)
        guide_ribs('Tail lamp • outer turn prism',tlamp,A([[698,1008],[847,1009]]),8.5,-4.0,[gun,smoked,steel,glint],2.32,4,.49)
        # Articulated reversing light with separate faceted bins
        R=poly([(504,940),(785,947),(809,938),(766,910),(590,907)],9)
        for piece in [R.intersection(inside),R.intersection(outside)]:
            if piece.area<5:continue
            plate('Tail lamp • reversing pod',tlamp,piece,onyx,-10.4,13,1.2,6)
            plate('Tail lamp • reversing reflector',tlamp,puff(piece,-4),gun,-9,6,.95,5)
            facet_field('Tail lamp • reverse optics',tlamp,puff(piece,-5.1),-8.36,3.16,.72,[steel,onyx,smoked,gun])
            bins=[]
            for k in range(515,805,15):
                P=puff(piece,-6).intersection(rect(k,925,4.4,31,1.34))
                if P.area>1:bins.append(P)
            bulk('Tail lamp • vertical prism banks',tlamp,bins,smoked,-7.7,4,.75,5)
            for zs in [917,921,927,932,936]:
                P=puff(piece,-4.6).intersection(box(489,zs,803,zs+1.6))
                plate('Tail lamp • transverse ribs',tlamp,puff(puff(P,-.55),.55),glint,-7,3,.22,6)
        # cut-glass side marker, separately set into the Q panel
        # Seat the side reflector parallel to the flank, behind the corner.
        def reflex(p,z,d=0):return tlamp(p,z,d-.18*(p-1024))
        mark=poly([(1036,1041),(1113,1043),(1103,1017),(1065,957),(1048,943),(1015,945)],[7,4,8,9,5,6])
        plate('Tail lamp • side reflex surround',reflex,puff(mark,6),black,-7.6,18,2.1,6)
        plate('Tail lamp • side marker',reflex,mark,red,-5,12,1.45,5)
        bead('Tail lamp • marker perimeter',reflex,puff(mark,-3.44),1.35,red_bright,-4.5,8)
        facet_field('Tail lamp • side reflector',reflex,puff(mark,-6.7),-4.71,2.83,.56,[red,red_dark,red_fac,oxblood])
        # Each horizontal flute ends at the same reveal around the reflector.
        flutes=puff(outside,-12).difference(puff(mark,10))
        for i,z in enumerate([966,985,1003,1023]):
            Q=flutes.intersection(poly([(1072-i*4,z),(1218,z+9),(1214,z+12),(1072-i*4,z+2)]))
            if Q.area>3:plate('Tail lamp • outer striation',tlamp,Q,optics,-11.2,12,.6,6)
tail_lighting()
log('Rear optics ready')

# APPENDAGES
# Trim and small brightwork
def tangent_frame(F,u,z,up=(0,0,1)):
    a,b,n,s=frame(F,u,z)
    r=unit(np.cross(A(up),n))
    if np.linalg.norm(r)<.1:r=unit(a)
    top=unit(np.cross(n,r))
    return F(u,z,0),r,top,n
def loftp(name,arr,m,flip=False,idx=None,caps=True):
    p=A(arr)
    nr,nc=p.shape[:2]
    fs=quads(nr,nc,True).tolist()
    if caps:
        # Capped with a fan so very small end loops stay clean under tessellation.
        base=(nr-1)*nc
        end=nr*nc
        p=np.vstack((p.reshape(-1,3),p[0].mean(axis=0),p[-1].mean(axis=0)))
        for i in range(nc):
            j=(i+1)%nc
            fs.extend([(end,j,i),(end+1,base+i,base+j)])
        if idx is not None:idx=np.concatenate((idx,np.zeros(2*nc,dtype=int)))
    return mesh(name,p,fs,m,idx,flip=flip)
def sec(k,t):return (np.abs(np.cos(t))**k+np.abs(np.sin(t))**k)**(-1/k)
def handle(cx,cz,num):
    # Pull with end stops, a recessed finger space and a separate locking end
    u=span(-111,111,69)
    rad=spl([(-111,.166),(-109,.41),(-104,.74),(-96,.95),(-81,1),(-60,.965),(-28,.90),(24,.89),(64,.948),(77,.972),(96,.913),(106,.72),(110,.38),(111,.165)],'a')
    t=span(0,tau,35)[:-1][None,:]
    co=np.cos(t);sn=np.sin(t);e=sec(2.56,t)
    x=u[:,None]
    r=rad(x)
    z0=cz-.044*x+1.5*np.sin((x+102)/206*pi)
    # stop supports grow inwards into the skin
    yfront=(937.5 if num==1 else 942.85)-5.5*(x/110)**2-20*ease(86,111,np.abs(x))
    heel=886+23*ease(86,60,np.abs(x))-13*ease(77,106,np.abs(x))
    y0=(yfront+heel)/2
    radius=(yfront-heel)/2
    pts=v3(cx+x,y0+radius*co*e*r-3.7*sn, z0+19.36*r*sn*e)
    idx=np.tile(np.where(sn.ravel() < -.82,1,0),len(x)-1)
    title=('Front' if num==1 else 'Rear')+' door • pull'
    loftp(title,pts,[paint,paint2],idx=idx)
    # gap at the end cap and keyless touch ridges
    k=10
    sweep(title+' gasket',pts[k],.77,seal,8,True,up=(1,0,0))
    for j in range(3):
        ii=13+j
        sweep(title+' touch ridge',pts[ii,:3],.44,paint,6)
    for j in [-1,1]:
        yy=hull(cx+j*97,cz-j*4) [1]
        bulbs(title+' base seal',(cx+94*j,yy+2.7,cz-j*4),(13.5,6.7,13.4),seal,23,10)
    if num==1:
        q=pts[8,0]
        bulbs(title+' lock cover',q+[0,.18,0],(1.74,.55,1.29),paint2,18,9)
def fender_insert():
    with pair():
        bezel('Wing • diagonal vent',hull,side_vent,[(-.75,-11),(-.64,-1),(.8,.52),(2.3,.9),(3.2,.2),(4.4,-3.2),(5.1,-14),(6,-26),(1,-27),(-.75,-11)],[seal,black,gun],[0,0,2,1,1,1,1,0,0],4.7)
        plate('Wing • outlet base',hull,puff(side_vent,-3.2),deep,-21,5,.9,6)
        q=poly([(990,696),(977,702),(902,570),(853,516),(861,523),(912,611)],5)
        plate('Wing • turning vane',hull,puff(side_vent,-4.1).intersection(q),black,-1.7,14,1.25,4.8)
        for z in [564,607,651,693]:
            q=poly([(811,z-7),(1008,z+1),(1008,z+6),(811,z-1)])
            P=puff(side_vent,-4).intersection(q)
            if not P.is_empty:plate('Wing • slats',hull,P,onyx,-4.5,16,.8,6)
        q=A([[989,701],[934,603],[887,552],[852,516]])
        line('Wing • blade rim',hull,q,1.28,gun,-1.55,8)
def sensors():
    def sensor(name,F,u,z,m,dep,r):
        q=oval(u,z,r,r,34)
        plate(name+' • reveal',F,q,seal,dep+.26,3,.51,6)
        plate(name+' • flush face',F,puff(q,-1.27),m,dep+.56,3.1,.65,5)
        bead(name+' • seat',F,puff(q,.24),.57,m,dep+.22,7)
    with pair():
        sensor('Front parking aid',front,306,513,trim,-2.58,10.6)
        sensor('Air curtain • transducer',front,813,536,trim,-5.78,11)
        sensor('Front corner parking aid',front,1041,582,paint,.1,10.85)
        sensor('Rear bumper • parking aid',rear,279,493,paint,.1,10.6)
        sensor('Rear corner parking aid',rear,1149,531,paint,.1,10.4)
        # jacking port in the return of the body skirt
        recess=poly([(733,249),(746,269),(856,269),(870,249)],7)
        plate('Sill • jacking notch',hull,recess,seal,1.4,6,1.6,7)
        plate('Sill • notch cap',hull,puff(recess,-3.7),trim,2.1,5,.74,7)
        for i,(x,z) in enumerate(handles):handle(x,z,i+1)
fender_insert()
sensors()
# Mirror head designed around an asymmetric, curved reflector
def build_mirrors():
    with pair():
        # painted foot and arm pivot at the A-post
        sail=poly([(498,1107),(518,1194),(547,1232),(697,1115),(703,1097),(642,1082),(532,1090)],[19,26,8,9,9,18,15])
        plate('Mirror • sail gasket',sideglass,sail,seal,4.82,16,2,7)
        plate('Mirror • sail',sideglass,puff(sail,-4.3),black,8.63,9,2.3,7)
        pts=[]
        ang=span(0,tau,37)[:-1]
        support=A([[796,606,1113,66,20],[808,614,1111,80,24],[821,621,1110,83,26],[835,639,1109,65,26],[851,661,1107,51,24],[874,675,1105,39,22],[896,675,1107,36,21],[914,668,1111,39,23],[929,663,1120,36,24],[938,661,1127,33,25]])
        for y,x,z,rx,rz in support:
            pts.append(v3(x-33-88*ease(798,873,y)+rx*np.cos(ang)*sec(2.56,ang),y,z+rz*np.sin(ang)*sec(2.56,ang)+7*ease(816,900,y)))
        loftp('Mirror • stalk',pts,black,True)
        bulbs('Mirror • hinge',(541,915,1118),(37,39,19),trim,42,18)
        # organic perimeter, split on the longitudinal indicator line
        top=path2([(854,1141),(856,1192),(867,1225),(889,1242),(919,1250),(951,1248),(994,1240),(1034,1225),(1060,1206),(1076,1182),(1085,1156),(1085,1141)],92)
        bot=path2([(1085,1141),(1080,1122),(1067,1110),(1042,1103),(1004,1099),(942,1098),(893,1100),(870,1104),(858,1117),(854,1141)],64)
        q=np.vstack((top,bot[1:-1]))+[0,7]
        lid=poly(q)
        def glass(y,z,d=0):
            return v3(473-.283*(y-949)-.037*(z-1180)-d,y,z)
        def silver(y,z,d=0):
            return glass(y,z,d+5.5-.000287*(y-968)**2-.000447*(z-1180)**2)
        # rear rim with a recessed very slightly convex silvered pane
        bezel('Mirror • rolled black rim',glass,lid,[(-.65,-12.4),(-.8,-3),(-.35,2),(.8,5),(3.3,7),(9,7.2),(12,6.63),(15,4.2),(16,.65),(18,-1.62),(19,-6.7),(19,-18),(3,-18),(-.65,-12.4)],[black,seal,onyx],[0,0,0,0,0,0,0,0,1,1,1,2,2],4.2)
        plate('Mirror • insulated mount',glass,puff(lid,-10),seal,-8.1,9,1.5,7)
        plate('Mirror • silvered glass',silver,puff(lid,-16.65),mirror,-4.23,4.2,1.35,5.4)
        bead('Mirror • silvered edge',silver,puff(lid,-17.7),.62,steel,-4.3,9)
        t=span(0,pi/2-.032,42)[:,None]
        # plan pulls in towards the outboard tip
        def head(q):
            y0=q[None,:,0]
            v=q[None,:,1]
            ra=np.cos(t)**.934
            y=952+(y0-952)*ra
            z=1148+(v-1148)*np.cos(t)**.84
            # Start beyond the rolled rim. Let the gasket fill the 1 mm
            # reveal, keeping the painted shell clear of the black flange.
            bulge=125.6*np.sin(t)**.91
            x=473-.283*(y-949)-.037*(z-1180)+bulge+13.4
            x+=17*np.sin(t)*np.cos(t)*((v-1148)/109)
            return v3(x,y,z)
        hh=head(q)
        indices=np.tile(np.where(np.arange(len(q))<len(top)-1,0,1),len(hh)-1)
        loftp('Mirror • ice cap',hh,[paint,black],True,indices)
        sweep('Mirror • joint shadow',hh[0],1.32,seal,8,True,(1,0,0))
        seam=np.vstack((hh[:,len(top)-1],hh[::-1,0]))
        sweep('Mirror • belt',seam,2.22,black,10)
        # Follow the outward normal through the tip of the repeater.
        p=hh[2:36,len(top)-1].copy()
        dx,dy,_=np.gradient(p,axis=0).T
        p+=unit(v3(-dy,dx,0))*1.64+[0,0,2.45]
        sweep('Mirror • indicator',p,np.minimum(1.88,.64+2.6*np.sin(span(0,pi,len(p)))),glint,10)
        bulbs('Mirror • camera housing',(513,985,1109),(13.4,13.6,7.4),trim,30,12)
        bulbs('Mirror • downward lens',(513,985,1103),(6.7,6.8,2.74),darkglass,30,13)
build_mirrors()
log('Handles, mirrors, vent inserts and sensors ready')

# Embossed Richter artwork. Coordinates are traced in the supplied badge's 512 px
# design space; metal, lacquer and each enamel crescent have separate surfaces.
pulse=A([(61,254),(148,247),(168,224),(184,258),(206,194),(226,274),(255,110),(278,291),(298,181),(318,261),(332,220),(350,258),(362,247),(451,254),(365,262),(349,282),(332,248),(315,298),(300,233),(275,393),(253,191),(228,339),(204,234),(186,290),(165,246),(153,262)])
badgeink=mat('Insignia • black enamel',(.0045,.0052,.006),.41,.124,.76,.073)
def badge(name,F,u,v,r):
    o,rgt,top,n=tangent_frame(F,u,v)
    if n[2]>.88:
        rgt=A([0.,1.,0.]);top=unit(np.cross(n,rgt))
    base=plane(o,rgt,top,n)
    def dome(a,b,d):return base(a,b,d+4.75-.00109*(a*a+b*b))
    circle=oval(0,0,r,r,124)
    # folded chrome perimeter, satin centre, narrow bright cut lines
    plate(name+' • seal',base,circle,seal,.7,9,1,5)
    bezel(name+' • bright ring',base,circle,[(0,-5),(-.2,-.7),(0,.43),(.55,1.27),(1.4,1.98),(3.34,2.78),(4.42,2.94),(4.87,2.62),(5.34,1.54),(5.33,-4.4),(0,-5)],[chrome,alu,gun],[2,0,0,0,1,0,2,0,2,2],2.8)
    plate(name+' • enamel',dome,puff(circle,-4.75),badgeink,.0,5,.52,3.23)
    bead(name+' • inner keyline',dome,puff(circle,-5.37),.43,steel,.25,8,2.7)
    for s,c in [(1,blue),(-1,scarlet)]:
        ang=span(.175,pi-.175,74)
        q=np.vstack((np.column_stack((175*np.cos(ang),175*s*np.sin(ang))),np.column_stack((155*np.cos(ang[::-1]),155*s*np.sin(ang[::-1])))))*(r/226.)
        P=poly(q)
        plate(name+' • crescent rim',dome,puff(P,.24),gun,.57,1,.19,2.5)
        plate(name+' • '+('blue' if s==1 else 'red')+' enamel',dome,P,c,1.07,1.21,.378,2)
    P=poly((pulse-[255.3,254.6])*[r/226.,-r/226.])
    plate(name+' • relief',dome,puff(P,.185),gun,.61,.92,.13,2.4,refine=1)
    plate(name+' • waveform',dome,puff(P,.089),chrome,1.3,1.3,.061,1.75,refine=.9)
    # bright satin face keeps the emblem readable under a dark sky
    plate(name+' • satin cut',dome,puff(puff(P,-.408),.149),alu,1.384,.27,.056,2.2)
badge('Bonnet insignia',bonnet,0.,79.,42.5)
badge('Liftgate insignia',rear,0.,1106.,46.3)
def legend():
    # squared, raked custom lettering with a separate bright facet
    k3=[
       poly([(0,0),(.33,0),(.33,.411),(.907,0),(1.37,0),(.654,.513),(1.337,1),(.88,1),(.33,.577),(.33,1),(0,1)],.018,4),
       poly([(0,1),(1.019,1),(1.123,.964),(1.164,.879),(1.159,.672),(1.119,.569),(1.044,.51),(1.126,.472),(1.163,.376),(1.139,.137),(1.078,.049),(.985,0),(0,0),(0,.198),(.797,.198),(.846,.233),(.86,.372),(.816,.415),(.24,.415),(.24,.608),(.806,.608),(.866,.655),(.872,.769),(.832,.803),(0,.803)],.025,5)]
    R=poly([(0,0),(.25,0),(.25,.385),(.546,.385),(.846,0),(1.156,0),(.84,.392),(.963,.401),(1.072,.486),(1.096,.601),(1.096,.829),(1.054,.936),(.957,1),(0,1)],.016,5)
    R=R.difference(poly([(.251,.593),(.804,.593),(.846,.63),(.846,.751),(.81,.793),(.251,.793)],.012,4))
    I=box(0,0,.25,1)
    C=poly([(1.039,.652),(1.04,.819),(1,.916),(.889,1),(.158,1),(.051,.948),(0,.848),(0,.147),(.061,.043),(.18,0),(.89,0),(1,.045),(1.044,.153),(1.04,.342),(.79,.342),(.776,.222),(.257,.222),(.257,.783),(.78,.783),(.79,.652)],.031,5)
    H=poly([(0,0),(.258,0),(.258,.389),(.812,.389),(.812,0),(1.071,0),(1.071,1),(.812,1),(.812,.61),(.258,.61),(.258,1),(0,1)],.014,4)
    T=poly([(0,1),(1.084,1),(1.084,.783),(.67,.783),(.67,0),(.408,0),(.408,.783),(0,.783)],.01,4)
    E=poly([(0,0),(.987,0),(.987,.219),(.259,.219),(.259,.406),(.856,.406),(.856,.603),(.259,.603),(.259,.795),(.987,.795),(.987,1),(0,1)],.01,4)
    def text_run(name,letters,center,height,width,skew=.25):
        seq=[];u=0
        for P in letters:
            seq.append(sh.affinity.translate(P,xoff=u));u+=P.bounds[2]+.123
        w=u-.123
        for P in seq:
            Q=sh.affinity.affine_transform(P,[-width/w,-height*skew,0,height,center+width/2+height*skew/2,753-height/2])
            plate(name+' • gasket',rear,puff(Q,.24),seal,1.65,3.2,.38,5,refine=1.65)
            plate(name+' • chrome relief',rear,Q,chrome,5.42,5,.93,4,refine=1.23,div=4)
            plate(name+' • machined face',rear,puff(Q,-.91),alu,5.479,.43,.12,3,refine=1.2)
    text_run('K3',k3,523,33.6,101,.373)
    text_run('RICHTER',[R,I,C,H,T,E,R],-515,26.3,218,.244)
legend()
log('Insignia and lettering ready')

# Low profile roof rails and tapered antenna
def build_rails():
    with pair():
        x=span(-1783,204,199)[:,None]
        cy=edge_width(x)-28
        v=(x+1783)/1987
        end=np.minimum(v,1-v)
        ry=29.5*np.sqrt(np.maximum(.002,1-np.exp(-120*end)))
        rz=(.083+.917*ease(0,.126,end)**.504)
        # longitudinally drafted top rail, dark gasket and upper insert
        t=span(0,tau,45)[None,:-1]
        h=sec(2.64,t)
        y=cy+ry*np.cos(t)*h
        z=roof(x,cy)[...,2]-2.49+(23.34+22.79*np.sin(t)*h)*rz
        q=v3(x,y,z)
        idx=np.tile(np.where(np.sin(t).ravel()<-.63,1,0),len(x)-1)
        loftp('Roof • flush rail',q,[black,seal],idx=idx)
        c=roof(x[:,0],cy[:,0],-.91)
        sweep('Roof • foot seal',c,ry[:,0]*.906,seal,30,False,(0,0,1),aspect=.224)
        # end cap joints separate the rail from its integrated foot
        for k in [19,179]:
            sweep('Roof • rail joint',q[k],.46,trim,6,True,(1,0,0))
    # lower surface of antenna follows the roof curvature
    inset=path2([(-1541,0),(-1562,20),(-1624,42),(-1690,54),(-1743,60),(-1758,56),(-1761,39),(-1761,0)],67)
    P=poly(np.vstack((inset,inset[-2:0:-1]*[1,-1])))
    plate('Antenna • foot seal',roof,P,seal,2.2,4.1,1.26,7)
    plate('Antenna • moulded base',roof,puff(P,-2.3),paint,7.43,6.3,2.4,6)
    x=span(-1759,-1543,75)[:,None]
    rw=spl([(-1759,31),(-1754,51),(-1740,56),(-1680,50),(-1625,40),(-1564,19),(-1543,2)],'a')
    zh=spl([(-1759,1615),(-1753,1627),(-1740,1642),(-1729,1658),(-1724,1671),(-1717,1676),(-1698,1675.2),(-1673,1671),(-1649,1664),(-1624,1654),(-1582,1634),(-1558,1624),(-1543,1621)],'p')
    t=span(0,tau,49)[None,:-1]
    h=sec(2.75,t)
    c=np.cos(t)*h; sn=np.sin(t)*h
    y=rw(x)*c*(1-.45*np.maximum(0,sn)-.205*np.maximum(0,sn)**2)
    z0=roof(x,y)[...,2]+3.55
    z=z0+(zh(x)-z0)*(.045+.955*np.maximum(0,sn)**.968)+3.95*np.minimum(0,sn)
    # close along the base without pushing a fin underneath the roof panel
    z=np.maximum(z,z0-2.5)
    q=v3(x,y,z)
    loftp('Antenna • shark fin',q,paint)
# The inverse mapping tracks the actual swept backlight for the lower spoiler
# surface. This keeps the airfoil clear of the glass even at its short tips.
def backlight_z(x,y):
    h=np.clip(600+(x+1840)*1.49,40.,600.)
    s=y*760/edge_width(h-2440)
    for k in range(5):
        p=liftlight(s,h)
        a=(liftlight(s+.25,h)-p)*4
        b=(liftlight(s,h+.25)-p)*4
        du=x-p[...,0];dv=y-p[...,1]
        det=a[...,0]*b[...,1]-a[...,1]*b[...,0]
        s+=(du*b[...,1]-dv*b[...,0])/det
        h+=(-du*a[...,1]+dv*a[...,0])/det
        h=np.clip(h,10,600)
    return liftlight(s,h)[...,2]
def spoiler_surface(y,t,d=0):
    v=y/606.
    r=np.abs(v)
    start=1561+crown_at(-1840,v)
    edge=1539-14*v*v-8.4*v**8+3.4*gauss(r-.823,.091)
    endx=-2108+26*v*v+21*gauss(r-.641,.194)+121*ease(.802,1.016,r)
    x=mix(-1842.,endx,t)
    ytip=y*(1+.011*t)
    z=mix(start,edge,t)+9.6*np.sin(pi*t)+1.1*np.sin(2*pi*t)+4.2*ease(.79,1,t)+d
    return v3(x,ytip,z)
def build_spoiler():
    a=span(-606,606,215)
    t=span(0,1,57)[:,None]
    p=spoiler_surface(a,t)
    xx,yy,zz=[p[...,k] for k in range(3)]
    # Metal over an injection-moulded underside with a dark radius behind the cut.
    chord=1-.27*ease(.817,1,np.abs(yy/611))
    h=6.6+(30.8*np.sin(pi*t)**.92+35.8*t)*chord
    under=p.copy()
    under[...,0]+=4.3*t
    under[...,1]*=.996
    glass_height=backlight_z(under[...,0],under[...,1])
    under[...,2]=np.minimum(zz-4.1,np.maximum(zz-h,glass_height+1.7))
    tip=p[-1]
    foot=under[-1]
    lip=A([tip,tip+[-2.4,0,-1.22],tip+[-3.5,0,-3.71],mix(tip,foot,.224)+[-4.21,0,0],
           mix(tip,foot,.319)+[-3.77,0,0],mix(tip,foot,.349)+[-3.07,0,0],mix(tip,foot,.437)+[-3.54,0,0],
           mix(tip,foot,.761)+[-4.9,0,0],mix(tip,foot,.937)+[-2.9,0,0],foot])
    path=np.concatenate((p[:-1],lip,under[-2::-1]))
    nr,nc=path.shape[:2]
    faces=quads(nr,nc,False,True).tolist()
    inds=[0]*(len(p)-1)+[0,0,0,0,2,1,1,1,1]+[1]*(len(p)-1)+[2]
    materials=np.repeat(inds,nc-1).tolist()
    for col in [0,nc-1]:
        for i in range(len(p)-1):
            cap=[i*nc+col,(i+1)*nc+col,(nr-2-i)*nc+col,(nr-1-i)*nc+col]
            faces.append(cap if not col else cap[::-1])
            materials.append(1)
        cap=[i*nc+col for i in range(len(p)-1,nr-len(p)+1)]
        faces.append(cap if not col else cap[::-1])
        materials.append(1)
    mesh('Roof • liftgate spoiler',path,faces,[paint,black,seal],materials)
    with pair():
        # The two side cheeks sweep down to a tapered shoe on the glass.
        tt=span(.204,1,69)
        top=spoiler_surface(np.full_like(tt,606),tt,-2.8)
        bottom=liftlight(749,span(560,398,len(tt)),2.)
        end=liftlight(749,322,2.)
        v=span(0,1,33)[:,None]
        arc=bez([top[-1],top[-1]+[-13,.4,-10],end+[-2,-2,21],end+[-1.8,-.38,3.7]],len(v))
        top=np.vstack((top,arc[1:]))
        bottom=np.vstack((bottom,liftlight(749,span(398,322,len(v))[1:],2)))
        cross=np.array([(0,-6.5),(.01,-2),(.05,.5),(.15,1.37),(.71,2.67),(.91,1.6),(.979,.25),(1,-2),(.98,-7),(.797,-11.1),(.29,-13.7),(.06,-11)])
        fade=1-.548*ease(0.81,1,span(0,1,len(top)))
        rows=[mix(top,bottom,f)+v3(0,dy*fade,0) for f,dy in cross]
        loftp('Roof • outer spoiler cheek',np.stack(rows,axis=1),black)
        sweep('Roof • cheek seal',bottom,2.65,seal,9)
        sweep('Roof • end cap welt',top,1.1,black,9)

    # single slim stop light visible below the lip
    def br(y,z,d=0):
        a=spoiler_surface(y,1,0.)
        return a+v3(-3.8-d,y*0,z-31.4)
    P=rect(0,0,382,19,9)
    plate('High stop lamp • recess',br,P,black,1.42,15,1.8,8)
    plate('High stop lamp • lens',br,puff(P,-2.89),red_dark,3.85,6,1.3,6)
    guide_ribs('High stop lamp • optical cells',br,A([[-178,0],[178,0]]),6.83,4,[red,red_dark,red_fac],3.2,2,.3)
    line('Liftgate • spoiler gap',roof,[(-1839,-605),(-1839,605)],2.09,seal,-1.7,9)
def wipers():
    # Two offset low-profile front blades on independent pressed arms
    for i,(left,right,pivot,base,slope) in enumerate([(-503,9,-118,24.,5.8),(-57,511,378,38.,-11.6)]):
        title='Front wiper '+str(i+1)
        u=span(left,right,82)
        t=span(0,1,len(u))
        z=base+slope*t+2.8*np.sin(pi*t)
        q=np.column_stack((u,z))
        line(title+' • rubber',windscreen,q,2.65,seal,2.64,8)
        p=fmap(windscreen,q,6.38)
        sweep(title+' • spine',p,4.61*(.62+.38*np.sin(pi*t)),trim,10)
        sl=stroke(q,4.6)
        plate(title+' • spoiler',windscreen,sl,trim,8.51,6.82,1.78,6.5)
        mid=(left+right)*.5
        zmid=base+slope*.5+1.3
        P=rect(mid,zmid,88,15,5)
        plate(title+' • coupler',windscreen,P,black,15,12,2,5.5)
        q=path2([(pivot,8),(pivot-34,9),(pivot-63,10.2),(mid,zmid)],32)
        plate(title+' • arm',windscreen,stroke(q,5.67),trim,13.65,9.8,1.35,7)
        plate(title+' • spindle',windscreen,oval(pivot,10,14.3,11,34),seal,16,18,2,5.4)
    # rear wiper across the bottom of the backlight
    F=liftlight
    pivot=oval(0,65,32,26,44)
    plate('Tail wiper • pivot boot',F,pivot,seal,14.5,21,2.9,5)
    plate('Tail wiper • spindle',F,oval(0,65,21,20,43),trim,29,19,3,5)
    q=path2([(-16,68),(-158,78),(-324,82),(-462,80)],70)
    line('Tail wiper • blade',F,q,3.1,seal,3.2,9)
    plate('Tail wiper • beam',F,stroke(q,6.25),trim,11,9,1.77,8)
    line('Tail wiper • spine',F,q,3.36,onyx,11.7,9)
    housing=poly([(22,59),(18,81),(-5,89),(-135,93),(-207,88),(-278,73),(-275,61),(-196,65),(-55,56),(-7,47)],8)
    def FW(y,v,d):return F(y,v,d+16*ease(-286,-38,y))
    plate('Tail wiper • arm',FW,housing,trim,21.48,16.4,3.75,5)
    line('Tail wiper • arm rib',FW,path2([(-32,83),(-139,87),(-220,80),(-260,72)],40),.96,onyx,21.9,8)
    plate('Tail wiper • hinge cover',FW,rect(-6,68,61,36,15),onyx,23,13,2.25,5)
    plate('Tail wiper • knuckle',F,rect(-262,75,54,19,4.5),trim,17,11,1.76,6)
build_rails()
build_spoiler()
wipers()
log('Roof equipment, spoiler and wipers ready')

# UNDERBODY
# Lower sill return, multi-piece belly pans and external shields. The roof,
# doors and floor enclose free space. No cabin fixtures occupy that volume.
def down(x,y,d=0):
    z=247.5+9.2*ease(847,2030,np.abs(x))+21*ease(-1710,-2260,x)
    z-=12.4*gauss(x-1252,875)
    z+=5.12*gauss(y,134)
    return v3(x,y,z-d)
def undershell():
    # stamped sill return under the doors
    with pair():
        a=span(-974,973,149)
        shell=hull(a,248,0)
        row=[]
        for dy,z in [(0,249.5),(2,246.4),(6,243.5),(13,241),(27,239),(69,237.6),(144,236.5),(172,238.9),(182,247),(192,270)]:
            row.append(v3(a,shell[:,1]-dy,z))
        grid('Rocker • underside return',row,[paint,paint2,trim],mi=[0,0,0,0,1,1,2,2,2])
        # actual reinforced support pads in the underside
        for x in [807,-789]:
            pod=rect(x,749,125,89,18)
            plate('Sill • support foot',down,pod,trim,19,28,2.9,13)
            plate('Sill • support block',down,puff(pod,-10.1),seal,24,10,2.25,11)
            for i in [-1,0,1]:
                plate('Sill • pad rib',down,rect(x+i*24,750,7,61,3),trim,25,4,1.35,9)
    # front and rear pans respect the two 0.86 m arch openings
    base=poly([(-2239,0),(-2206,476),(-2153,758),(-2073,820),(-1916,850),(-1881,806),(-1881,606),(-1827,568),(-1015,568),(-970,603),(-969,748),(978,748),(978,609),(1025,568),(1835,568),(1891,603),(1891,832),(1938,868),(2050,784),(2140,581),(2182,426),(2199,0)],[0,38,33,26,17,13,4,10,10,7,5,7,7,10,8,7,17,22,26,26,26,0])
    # base polygon uses Y reflection here
    def symy(p):return p.union(sh.affinity.scale(p,xfact=1,yfact=-1,origin=(0,0)))
    P=symy(base)
    plate('Body bottom • sealed undertray',down,P,liner,-2,33,4.2,(39,35),back=trim)
    with pair():
        # tighten the visible gap to each wheelhouse
        for x in [hub,-hub]:
            p=rect(x,553,935,106,33)
            plate('Wheelhouse • lower closure',down,p,liner,-2,43,3,27)
        pan=poly([(-954,686),(963,686),(959,369),(678,167),(287,167),(-256,150),(-588,174),(-950,349)],25)
        plate('Undertray • side pan',down,pan,trim,10,20,4,24)
        for yy in [277,419,464,612]:
            p=puff(pan,-34).intersection(rect(0,yy,1357 if yy<300 else 1766,22,10))
            plate('Undertray • formed rib',down,p,onyx,14,8,2.3,23)
        for xx in [-867,-424,0,416,869]:
            for yy in [637,384]:
                p=oval(xx,yy,10.5,10.5,16)
                plate('Undertray • push fastener',down,p,seal,12,4,1,10)
                plate('Undertray • socket',down,oval(xx,yy,5.5,5.5,6),gun,14,4,.6,9)
    throat=symy(poly([(914,0),(932,502),(1080,540),(1757,542),(1995,419),(2118,208),(2136,0)],[0,56,32,35,33,28,0]))
    plate('Engine • formed splashguard',down,throat,trim,15,22,4.3,23)
    # slotted lower protection and a service access cover
    with pair():
        p=poly([(1071,414),(1240,503),(1712,501),(1970,365),(1894,255),(1245,261)],26)
        plate('Engine • deflector',down,p,onyx,20,14,3,19)
        vents=[]
        for i in range(6):
            x=1281+i*88
            vents.append(poly([(x-14,334),(x+15,334),(x+65,441),(x+36,441)],8))
        Q=unary_union(vents)
        bulk('Engine • vent bed',down,vents,deep,21,3,.76,14)
        for v in vents:
            line('Engine • louvre ridge',down,path2([outline(v)[0],outline(v)[7],outline(v)[12]],14),1.92,trim,21.7,8)
    plate('Engine • sump cover',down,rect(1443,0,648,388,71),trim,25,14,4.5,21)
    bead('Engine • sump cover joint',down,rect(1443,0,621,356,59),2.2,seal,26,9,19)
    plate('Tunnel • heat shield',down,rect(-29,0,1971,315,78),gun,9,17,3.7,26)
    for i in [-1,1]:
        line('Tunnel • stiffening bead',down,[(-895,106*i),(856,106*i)],5.2,onyx,10,8,step=52)
    plate('Rear • lower cover',down,rect(-1375,0,861,1026,123),trim,10,27,4.3,27)
    with pair():
        p=poly([(-1986,540),(-1879,497),(-1368,443),(-1072,319),(-1106,189),(-1715,181),(-1966,337)],28)
        plate('Rear • splash shield',down,p,onyx,13,11,2.7,19)
    # Tapered lower infill behind the chin, meeting the centre blade and tray.
    y=span(-797,797,171)
    xx=2124-158*ease(420,862,np.abs(y))
    small=ease(670,797,np.abs(y))
    z0=230+5*small
    # Rounded section with sealed ends, kept just inboard of the apron.
    row=[v3(xx+9,y,269),v3(xx+4,y,z0+5),v3(xx+1,y,z0+1.2),v3(xx-4,y,z0),
         v3(.54*xx+870,y,z0-2),v3(1906,y,z0),v3(1900,y,z0+3),v3(1897,y,z0+9),
         v3(1897,y,264),v3(1931,y,270)]
    loftp('Front • apron undertray',np.stack(row,axis=1),trim)
    # hidden joins into the rear valance cove
    p=span(-763,763,97)
    z=266+15*ease(344,745,np.abs(p))
    m=rear(p,z,-5)
    q=down(-2166,p*.91,1)
    grid('Rear • lower deflector',[m,mix(m,q,.35)-[0,0,8],q],trim,flip=True)
undershell()
log('Outer floor panels ready')

# APPEARANCE
# Grazing reflections of single-sheet glass, with colour carried in the path.
# The universal output remains simple Principled PBR for GLB and viewport preview.
def optical_sheet(m,rgb,ior,rough):
    nt=m.node_tree
    def node(typ,name,x,y):
        q=nt.nodes.new('ShaderNode'+typ)
        q.label=name
        q.location=(x,y)
        return q
    # A pane in air has the same first-interface response in either direction.
    # The facing output at 0.5 is 1 - abs(N.V), including the back face.
    wt=node('LayerWeight','Air on both sides',-1100,-426)
    wt.inputs['Blend'].default_value=.5
    power=node('Math','Grazing response',-913,-426)
    power.operation='POWER'
    power.inputs[1].default_value=5
    nt.links.new(wt.outputs['Facing'],power.inputs[0])
    fr=node('Math','Fresnel',-702,-319)
    fr.operation='MULTIPLY_ADD'
    f0=((ior-1)/(ior+1))**2
    fr.inputs[1].default_value=1-f0
    fr.inputs[2].default_value=f0
    nt.links.new(power.outputs[0],fr.inputs[0])
    thru=node('BsdfTransparent','Tint through one thickness',-539,-500)
    thru.inputs['Color'].default_value=(*rgb,1)
    shine=node('BsdfAnisotropic','Polished surface',-538,-702)
    shine.inputs['Color'].default_value=(.994,.997,1,1)
    shine.inputs['Roughness'].default_value=rough
    mix=node('MixShader','Reflection and transmission',-267,-435)
    nt.links.new(fr.outputs[0],mix.inputs[0])
    nt.links.new(thru.outputs[0],mix.inputs[1])
    nt.links.new(shine.outputs[0],mix.inputs[2])
    output=node('OutputMaterial','Thin glazing • Cycles',119,-420)
    output.target='CYCLES'
    nt.links.new(mix.outputs[0],output.inputs[0])
    for n in nt.nodes:n.select=False
    nt.nodes.active=nt.nodes.get('Principled BSDF')
def refine_finish():
    cm=lambda key:bpy.data.materials.get('K3  '+key)
    for name,rgb,ior,r in [
        ('Laminated glass • windscreen',(.505,.586,.564),1.52,.043),
        ('Solar glass • side',(.395,.451,.431),1.52,.044),
        ('Privacy glass • aft',(.098,.117,.123),1.52,.05),
        ('Panoramic roof glass',(.057,.071,.08),1.52,.044),
        ('Optics • sealed lens',(.939,.946,.954),1.575,.038),
        ('Tinted rear optics',(.821,.693,.713),1.54,.046),
        ('Optical polycarbonate',(.959,.968,.98),1.55,.041),
        ('Projector glass',(.547,.638,.732),1.55,.028)]:
        m=cm(name)
        if m and not any(n.type=='OUTPUT_MATERIAL' and n.target=='CYCLES' for n in m.node_tree.nodes):optical_sheet(m,rgb,ior,r)
refine_finish()

def coat_finish(m,pearl):
    nt=m.node_tree
    if any(n.type=='OUTPUT_MATERIAL' and n.target=='CYCLES' for n in nt.nodes):return
    def node(typ,name,x,y):
        a=nt.nodes.new('ShaderNode'+typ);a.label=name;a.location=(x,y)
        return a
    surface=node('BsdfPrincipled','Pearl base and clearcoat' if pearl else 'Fine-grain polymer',-88,-746)
    base=nt.nodes['Principled BSDF']
    for p in base.inputs:
        u=surface.inputs.get(p.name)
        if u is not None and hasattr(u,'default_value'):u.default_value=p.default_value
    output=node('OutputMaterial','Physical finish • Cycles',298,-742)
    output.target='CYCLES'
    nt.links.new(surface.outputs[0],output.inputs[0])
    coords=node('TexCoord','Object space in metres',-1470,-814)
    grain=node('TexNoise','Microstructure',-1227,-804)
    nt.links.new(coords.outputs['Object'],grain.inputs[0])
    grain.inputs['Scale'].default_value=875 if pearl else 1880
    grain.inputs['Detail'].default_value=1.76
    grain.inputs['Roughness'].default_value=.55
    relief=node('Bump','Basecoat flake orientation' if pearl else 'Moulded grain',-402,-1146)
    relief.inputs['Strength'].default_value=.22 if pearl else .33
    relief.inputs['Distance'].default_value=.000066 if pearl else .000053
    nt.links.new(grain.outputs[0],relief.inputs['Height'])
    nt.links.new(relief.outputs[0],surface.inputs['Normal'])
    if pearl:
        flakes=node('TexVoronoi','Mica',-1225,-1233)
        flakes.voronoi_dimensions='3D'
        flakes.feature='F1'
        flakes.inputs['Scale'].default_value=729
        nt.links.new(coords.outputs['Object'],flakes.inputs[0])
        mask=node('MapRange','Mica coverage',-916,-1210)
        mask.interpolation_type='SMOOTHERSTEP'
        mask.inputs[1].default_value=.045
        mask.inputs[2].default_value=.362
        mask.inputs[3].default_value=1
        mask.inputs[4].default_value=0
        nt.links.new(flakes.outputs['Distance'],mask.inputs[0])
        sheen=node('Math','Flake reflectance',-668,-921)
        sheen.operation='MULTIPLY_ADD'
        sheen.inputs[1].default_value=.324
        sheen.inputs[2].default_value=.252
        nt.links.new(mask.outputs[0],sheen.inputs[0])
        nt.links.new(sheen.outputs[0],surface.inputs['Metallic'])
        tint=node('MixRGB','Warm white and iridescent particles',-674,-664)
        tint.inputs[1].default_value=(.784,.778,.768,1)
        tint.inputs[2].default_value=(.952,.979,1,1)
        nt.links.new(mask.outputs[0],tint.inputs[0])
        nt.links.new(tint.outputs[0],surface.inputs['Base Color'])
        finish=node('Math','Mica roughness',-401,-934)
        finish.operation='MULTIPLY_ADD'
        finish.inputs[1].default_value=-.181
        finish.inputs[2].default_value=.281
        nt.links.new(mask.outputs[0],finish.inputs[0])
        nt.links.new(finish.outputs[0],surface.inputs['Roughness'])
        surface.inputs['Coat Weight'].default_value=.92
        surface.inputs['Coat Roughness'].default_value=.091
        surface.inputs['Coat IOR'].default_value=1.52
        geo=node('NewGeometry','Clearcoat surface',-403,-1483)
        nt.links.new(geo.outputs['Normal'],surface.inputs['Coat Normal'])
    for n in nt.nodes:n.select=False
    nt.nodes.active=base
coat_finish(bpy.data.materials['K3  Glacier pearl • clearcoat'],True)
coat_finish(bpy.data.materials['K3  Basalt textured polymer'],False)

# FINISH
# Isolate verification set from deliverables. No render helpers in the master.
from mathutils import Vector
from bpy_extras.io_utils import axis_conversion
def stats():
    log('Parts',len(ext.objects),'vertices',sum(len(o.data.vertices) for o in ext.objects),'triangles',sum(len(o.data.loops)-2*len(o.data.polygons) for o in ext.objects))
    boxes=A([p for o in ext.objects if 'Mirror' not in o.name for p in o.bound_box])
    log('Body bounds, mm',boxes.min(axis=0)*1000,boxes.max(axis=0)*1000,'size',np.ptp(boxes,axis=0)*1000)
    limit=sorted(ext.objects,key=lambda o:max([abs(b[1]) for b in o.bound_box]),reverse=True)
    log('Widest',[(o.name,round(max(abs(b[1])*1000 for b in o.bound_box),1)) for o in limit[:9:2]])
def deliver(out=ROOT):
    for o in ext.objects:o.select_set(False)
    # Keep all data native, including shapes and lettering. No linked image dependencies.
    scene.render.engine='CYCLES';scene.cycles.device='GPU'
    scene.cycles.samples=96
    scene.view_settings.exposure=0
    scene.render.film_transparent=False
    for area in bpy.context.screen.areas:
        if area.type=='VIEW_3D':
            space=area.spaces.active
            space.overlay.show_overlays=False
            space.shading.type='SOLID'
            space.shading.color_type='MATERIAL'
            space.shading.light='STUDIO'
            space.shading.studio_light='paint.sl'
            space.shading.show_cavity=False
            space.shading.show_specular_highlight=True
            space.region_3d.view_rotation=Vector((-5.5,-7,-1.68)).to_track_quat('-Z','Y')
            space.region_3d.view_distance=6.18
            space.region_3d.view_location=(-.12,0,.883)
            space.clip_start=.005
    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=str(out/'exterior.blend'),compress=True)
    log('Packed master saved')
    bpy.ops.export_scene.gltf(filepath=str(out/'exterior.glb'),export_format='GLB',export_apply=True,export_cameras=False,export_lights=False,export_yup=True,export_tangents=False,export_texcoords=True,export_normals=True,export_animations=False,export_materials='EXPORT')
    log('GLB saved')
def aim(ob,target): ob.rotation_euler=(Vector(target)-ob.location).to_track_quat('-Z','Y').to_euler()
def studio():
    st=bpy.data.collections.new('Temporary lighting')
    scene.collection.children.link(st)
    # Soft studio. Match the far floor to the environment in camera rays only.
    neutral=(.225,.222,.224,1.)
    w=scene.world.node_tree
    env=w.nodes['Background']
    env.inputs[1].default_value=1.
    lw=w.nodes.new('ShaderNodeLightPath')
    m=w.nodes.new('ShaderNodeMixRGB')
    m.inputs[1].default_value=(.202,.21,.221,1)
    m.inputs[2].default_value=(.036,.039,.045,1)
    w.links.new(lw.outputs['Is Glossy Ray'],m.inputs[0])
    n=w.nodes.new('ShaderNodeMixRGB')
    w.links.new(m.outputs[0],n.inputs[1])
    n.inputs[2].default_value=neutral
    w.links.new(lw.outputs['Is Camera Ray'],n.inputs[0])
    w.links.new(n.outputs[0],env.inputs[0])
    floor=mat('Studio clay',(.064,.063,.064),0,.88,spec=.08)
    nt=floor.node_tree
    cd=nt.nodes.new('ShaderNodeNewGeometry')
    radius=nt.nodes.new('ShaderNodeVectorMath')
    radius.operation='LENGTH'
    nt.links.new(cd.outputs['Position'],radius.inputs[0])
    norm=nt.nodes.new('ShaderNodeMapRange')
    nt.links.new(radius.outputs['Value'],norm.inputs[0])
    norm.inputs[1].default_value=2.44
    norm.inputs[2].default_value=4.66
    norm.interpolation_type='SMOOTHERSTEP'
    switch=nt.nodes.new('ShaderNodeMixShader')
    em=nt.nodes.new('ShaderNodeEmission')
    em.inputs[0].default_value=neutral
    nt.links.new(norm.outputs[0],switch.inputs[0])
    nt.links.new(nt.nodes['Principled BSDF'].outputs[0],switch.inputs[1])
    nt.links.new(em.outputs[0],switch.inputs[2])
    nt.links.new(switch.outputs[0],nt.nodes['Material Output'].inputs[0])

    g=bpy.data.meshes.new('Sweep')
    g.from_pydata([(-2000,-2000,-.002),(2000,-2000,-.002),(2000,2000,-.002),(-2000,2000,-.002)],[],[(0,1,2,3)])
    g.materials.append(floor)
    st.objects.link(bpy.data.objects.new('Sweep',g))
    def soft(pos,tgt,width,height,pow,color=(1,1,1),spread=165):
        lamp=bpy.data.lights.new('Softbox','AREA')
        lamp.energy=pow;lamp.color=color
        lamp.shape='RECTANGLE';lamp.size=width;lamp.size_y=height;lamp.spread=radians(spread)
        ob=bpy.data.objects.new('Panel',lamp);st.objects.link(ob)
        ob.location=pos;aim(ob,tgt)
        ob.visible_glossy=False
        return ob
    soft((.5,1.3,5.85),(0,0,0),6.5,3.1,506,(1,.984,.962))
    soft((4.5,1.6,3.7),(1,0,.6),4.5,3.2,237,(1,.968,.946))
    soft((-2.3,-2.3,4.1),(-1,0,1),6.5,1.4,357,(.895,.93,1))
    soft((-4.7,2.65,3.2),(-1,.3,.8),3.6,2.1,222)
    soft((0,4.2,2.75),(0,0,1.2),7.4,.87,142,(.98,.99,1))
    soft((0,-4.2,2.75),(0,0,1.2),7.4,.87,142,(.98,.99,1))
    # reflective strip cards have camera visibility disabled
    def card(loc,dim,target,col,gradient=None):
        m=mat('Flag',col,0,.62,spec=.18,emit=1.01 if col>1 else 0)
        if gradient:
            nt=m.node_tree
            tex=nt.nodes.new('ShaderNodeTexCoord')
            xyz=nt.nodes.new('ShaderNodeSeparateXYZ')
            nt.links.new(tex.outputs['Generated'],xyz.inputs[0])
            ramp=nt.nodes.new('ShaderNodeValToRGB')
            ramp.color_ramp.interpolation='B_SPLINE'
            for i,(pos,val) in enumerate(gradient):
                el=ramp.color_ramp.elements[i] if i<2 else ramp.color_ramp.elements.new(pos)
                el.position=pos
                el.color=(val,val,val,1)
            nt.links.new(xyz.outputs['Y'],ramp.inputs[0])
            emis=nt.nodes.new('ShaderNodeEmission')
            nt.links.new(ramp.outputs['Color'],emis.inputs[0])
            nt.links.new(emis.outputs[0],nt.nodes['Material Output'].inputs[0])
        me=bpy.data.meshes.new('Flag')
        w,h=dim[0]*.5,dim[1]*.5
        me.from_pydata([(-w,-h,0),(w,-h,0),(w,h,0),(-w,h,0)],[],[(0,1,2,3)])
        me.materials.append(m);o=bpy.data.objects.new('Flag',me)
        st.objects.link(o);o.location=loc;aim(o,target)
        o.visible_camera=False;o.visible_shadow=False;o.visible_diffuse=False;o.visible_transmission=False
    for i in [-1,1]:
        card((.1,i*5,1.42),(11,1.45),(0,0,1),.043)
        card((.1,i*5,3.69),(11,.54),(0,0,1),.073)
        card((.25,i*4.8,3.31),(11.9,2.32),(0,0,.8),1.31,[(0,.98),(1,.021),(.375,.62),(.67,.094)])
        card((i*3.15,-.3,3.7),(7.6,1.13),(0,0,1),1.6,[(0,.91),(1,.11),(.38,1.41),(.67,.51)])
        card((5.6*i,-.2,1.33),(7.8,1.07),(0,0,.7),.095)
        card((5.44*i,0,3.93),(12,3.15),(0,0,1),1.35,[(0,1.18),(1,.037),(.34,.65),(.83,.073)])
    if globals().get('LIGHT_MAP'):
        for obj in st.objects:
            if obj.name!='Sweep':obj.hide_render=True
        envmap=w.nodes.new('ShaderNodeTexEnvironment')
        envmap.image=bpy.data.images.load(str(Path(bpy.utils.system_resource('DATAFILES'))/'studiolights/world'/(LIGHT_MAP+'.exr')))
        node=w.nodes.new('ShaderNodeMixRGB')
        w.links.new(envmap.outputs[0],node.inputs[1])
        w.links.new(lw.outputs['Is Camera Ray'],node.inputs[0])
        node.inputs[2].default_value=neutral
        w.links.new(node.outputs[0],env.inputs[0])
    cam=bpy.data.cameras.new('Evaluation')
    ob=bpy.data.objects.new('Evaluation',cam);st.objects.link(ob)
    scene.camera=ob
    scene.view_settings.exposure=-.02
    scene.cycles.samples=samples
    scene.cycles.denoiser='OPTIX'
    scene.cycles.adaptive_threshold=.018
    scene.cycles.use_denoising=True
    scene.cycles.max_bounces=6
    scene.cycles.transparent_max_bounces=18
    scene.render.use_persistent_data=True
    scene.render.resolution_x=width
    scene.render.resolution_percentage=100
    scene.render.image_settings.color_mode='RGB'
    def shot(tag,pos,tgt,lens=55,aspect=16/9,ortho=0,up=None,roll=0):
        st.objects['Sweep'].hide_render=(tag=='under')
        cam.type='ORTHO' if ortho else 'PERSP'
        cam.ortho_scale=ortho or 5.5
        cam.lens=lens
        cam.clip_start=.02
        ob.location=pos;aim(ob,tgt)
        if roll:ob.rotation_euler.rotate_axis('Z',radians(roll))
        if up is not None:ob.rotation_euler=up
        scene.render.resolution_y=round(width/aspect)
        scene.render.filepath=str(HERE/(globals().get('IMAGE_PREFIX','')+tag+'.png'))
        log('Render',tag)
        bpy.ops.render.render(write_still=True)
    settings={
    'd02':((3.1595,1.1981,.6763),(2.1726,.712,.8399),70.0823),
    'd04':((-5.8949,2.2275,1.007),(-2.2411,.777,.9749),136.9185),
    'e01':((6.8289,5.164,1.1043),(.3167,0,.8143),64.7594),
    'e02':((-11.725,7.0985,.7711),(-.4092,0,.7831),114.7608),
    'front3':((7.5,8.9,1.94),(.12,0,.841),81),
    'rear3':((-7.82,8.51,1.67),(-.3,0,.84),82),
    'front':((10.,0,.83),(0,0,.83),100,1.42,2.67),
    'rear':((-10.,0,.83),(0,0,.83),100,1.42,2.67),
    'side':((-.085,10,.842),(-.085,0,.842),100,2.46,5.24),
    'right':((-.085,-10,.842),(-.085,0,.842),100,2.46,5.24),
    'roof':((-.085,0,12),(-.085,0,0),100,16/9,5.22,(0,0,pi)),
    'high':((6,6.06,5.8),(-.08,0,.8),61),
    'aftHigh':((-6,6.6,4.4),(-.2,0,.8),65),
    'frontR':((6,-8,2.9),(.0,0,.81),67),
    'aftR':((-6,-8,2.74),(-.24,0,.84),67),
    'head':((3.4,1.69,1.17),(2.073,.712,.885),94),
    'tail':((-3.77,1.93,1.12),(-2.296,.704,1.015),89),
    'vent':((2.98,1.42,.78),(2.119,.708,.525),54),
    'grille':((4.65,.79,1.29),(2.182,.04,.755),67),
    'detail':((.62,3.66,1.17),(-.005,.885,.98),58),
    'deck':((-4.98,1.46,1.35),(-2.31,.27,.831),66),
    'arch':((1.35,4.5,.929),(1.426,.842,.58),59),
    'wing':((1.71,2.16,1.6),(.62,.986,1.184),76),
    'wingBack':((-.59,1.62,1.538),(.62,1.005,1.182),82),
    'bonnetMark':((2.629,.044,1.604),(2.111,0,.953),108),
    'hatchMark':((-3.036,.086,1.187),(-2.371,0,1.106),104),
    'ident':((-2.962,.76,.849),(-2.335,.521,.755),108),
    'brand':((-3.104,-.711,.81),(-2.326,-.519,.75),92),
    'roofTail':((-3.94,1.58,2.132),(-1.995,.022,1.43),53),
    'antenna':((-2.26,.91,1.96),(-1.64,0,1.64),95),
    'wiper':((-3.47,.305,1.94),(-2.26,-.192,1.26),69),
    'low':((4.291,5.91,.235),(.13,0,.82),50),
    'lowrear':((-4.5,5.9,.23),(-.33,0,.82),50),
    'under':((-.15,0,-12),(-.15,0,.85),100,16/9,5.4,(pi,0,0)),
    }
    for v in views:
        if v in settings:shot(v,*settings[v])
        else:log('Unknown view',v)
bpy.context.view_layer.update()
stats()
if stage=='deliver':deliver()
elif stage=='save':
    bpy.ops.wm.save_as_mainfile(filepath=str(HERE/'iteration.blend'))
if views!=['none']: studio()
log('Done')
