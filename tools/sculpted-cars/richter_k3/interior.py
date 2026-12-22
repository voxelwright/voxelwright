"""Richter K3 cabin and assembly. Blender 4.2, authored in mm.
blender -b --factory-startup -t 2 --python-exit-code 1 -P interior.py -- deliver
Requires numpy and the study's scipy, shapely, triangle, pillow libraries.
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
from body import fit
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
ext=bpy.data.collections.new('Interior')
scene.collection.children.link(ext)
bpy.context.preferences.filepaths.save_version=0
# Material values in linear light
def mat(name, rgb, metal=0, rough=.3, coat=0, cr=.10, spec=.5, emit=0, trans=0, alpha=1, ior=1.48):
    if np.isscalar(rgb): rgb=(rgb,)*3
    a=bpy.data.materials.new('Cabin • '+name)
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
fit_trim=False
def mesh(name,coords,faces,mats,mi=None,normals=None,smooth=True,flip=False):
    p=A(coords).reshape(-1,3)
    if fit_trim:p,normals=fit(p,normals)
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
        if mats[0] in finish:grain_uv(geo,p*1000,finish[mats[0]])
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
log('Build started',stage,[(a.name,a.type) for a in cprefs.devices if a.use])
from PIL import Image, ImageDraw, ImageFont
from scipy.ndimage import gaussian_filter
from functools import lru_cache
out=ROOT/'interior_work'
out.mkdir(exist_ok=True)
finish={}
def uv_layer(geo,uv):
    layer=geo.uv_layers.new()
    layer.data.foreach_set('uv',np.ascontiguousarray(uv,dtype='f').ravel())
def grain_uv(geo,p,size):
    # Local box mapping with constant texel density on all curved panels.
    n=len(geo.polygons)
    normals=np.empty(3*n,'f')
    geo.polygons.foreach_get('normal',normals)
    counts=np.empty(n,'i')
    geo.polygons.foreach_get('loop_total',counts)
    axis=np.argmax(abs(normals.reshape(-1,3)),axis=1).repeat(counts)
    ix=np.empty(len(geo.loops),'i')
    geo.loops.foreach_get('vertex_index',ix)
    uv=np.column_stack([p[ix,np.where(axis==0,1,0)],p[ix,np.where(axis==2,1,2)]])
    uv_layer(geo,uv/size)
def pic(name,im):
    path=out/(name+'.png')
    im.save(path)
    image=bpy.data.images.load(str(path))
    image.pack()
    return image
def nmap(name,h):
    vals=np.stack([(np.roll(h,1,1)-np.roll(h,-1,1)),(np.roll(h,-1,0)-np.roll(h,1,0)),np.ones_like(h)],axis=2)
    im=pic(name,Image.fromarray(np.uint8(np.clip((unit(vals)+1)*127.5,0,255))))
    im.colorspace_settings.name='Non-Color'
    return im
def finishmat(m,im,size,strength):
    finish[m]=size
    t=m.node_tree
    tex=t.nodes.new('ShaderNodeTexImage');tex.image=im;tex.location=(-780,-80)
    norm=t.nodes.new('ShaderNodeNormalMap');norm.location=(-412,-70)
    norm.inputs['Strength'].default_value=strength
    t.links.new(tex.outputs['Color'],norm.inputs['Color'])
    t.links.new(norm.outputs[0],t.nodes.get('Principled BSDF').inputs['Normal'])
    return m
rng=np.random.default_rng(78)
def noise(n,sd=0):
    h=rng.normal(size=(n,n))
    if sd:h=gaussian_filter(h,sd,mode='wrap')
    return h/h.std()
def pebble():
    n=768
    xy=np.indices((n,n)).transpose(1,2,0)
    pts=rng.uniform(0,n,(12500,2))
    warp=np.stack([noise(n,7),noise(n,7)],axis=2)
    dist=cKDTree(pts,boxsize=n).query(xy+warp*1.8,k=2)[0]
    h=.8*np.tanh((dist[:,:,1]-dist[:,:,0])/2.2)+.15*noise(n,.68)+.16*noise(n,4)
    return nmap('Nappa',gaussian_filter(h,.49,mode='wrap'))
grain=pebble()
brushed=nmap('Satin',.16*noise(512,(.49,18))+.035*noise(512))
fibre=nmap('Wool',noise(512,.64)*.35+noise(512,1.4)*.15)
hide=finishmat(mat('Graphite nappa',(.038,.037,.039),.015,.458,spec=.34),grain,114,.55)
insert=finishmat(mat('Charcoal nappa',(.042,.041,.043),.01,.485,spec=.32),grain,107,.51)
leather=finishmat(mat('Black hide',(.015,.0148,.016),0,.429,spec=.32),grain,100,.44)
dashmat=finishmat(mat('Soft grain',(.026,.026,.028),0,.534,spec=.306),grain,101,.33)
carpet=finishmat(mat('Needle felt',(.009,.0088,.009),0,.86,spec=.12),fibre,122,1.)
velour=finishmat(mat('Anthracite headlining',(.023,.022,.023),0,.81,spec=.19),fibre,58,.58)
beltmat=finishmat(mat('Seat belt webbing',(.026,.025,.025),0,.6,spec=.36),brushed,43,.8)
metal=finishmat(mat('Hairline aluminium',(.378,.368,.36),.72,.34),brushed,119,.17)
alloy=mat('Pale satin',(.52,.53,.545),.78,.253)
bright=mat('Cut chrome',(.73,.74,.75),.97,.14)
smoke=mat('Dark titanium',(.104,.108,.118),.77,.247)
black=mat('Piano lacquer',(.004,.005,.006),.21,.16,.62,.113)
button=mat('Soft touch keys',(.011,.011,.012),.03,.361,spec=.3)
plastic=mat('Basalt polymer',(.015,.015,.0165),.025,.466,spec=.24)
seal=mat('Elastomer',.008,0,.58,spec=.19)
thread=mat('Pearl grey thread',(.202,.195,.192),.04,.52)
deep=mat('Recess',.002,0,.77,spec=.07)
red=mat('Buckle red',(.59,.015,.009),.09,.32)
pearl=mat('Lamp diffuser',(.6,.586,.554),.36,.32,emit=.2)
white=mat('Etched legends',(.815,.814,.79),.2,.31,emit=.22)
cyan=mat('Ice',(.044,.27,.68),.08,.21,emit=.8)
ruby=mat('Signal',(.72,.025,.012),.19,.27,emit=.52)
amber=mat('Amber',(.85,.405,.07),.04,.32,emit=.57)
X=A([1,0,0]);Y=A([0,1,0]);Z=A([0,0,1])
top=plane((0,0,0),X,Y,Z)
side=plane((0,0,0),X,Z,Y)
front=plane((0,0,0),Y,Z,X)
def at(F,x,y,d):
    return lambda u,v,z:F(u+x,v+y,d+z)
def disk(n,F,u,v,r,m,d,h=2,bev=.5,seg=64):
    return plate(n,F,oval(u,v,r,r,seg),m,d,h,bev,22)
def patch(n,F,x,y,w,h,r,m,d,t,b,step=17):
    return plate(n,F,rect(x,y,w,h,r),m,d,t,b,step)
def arc(F,u,v,r,a,b,d=0,n=48):
    t=span(a,b,n)
    return F(u+r*np.cos(t),v+r*np.sin(t),d)
def sew(n,q,r=.56,pitch=4.65,m=thread,closed=False):
    a=looped(q) if closed else A(q)
    dist=pathlength(a)
    cnt=int(dist[-1]/pitch)
    if cnt<1:return
    u=np.arange(cnt)*dist[-1]/cnt
    p=arcinterp(u,dist,a);e=arcinterp(u+.68*pitch,dist,a)
    T=unit(e-p);N=unit(np.cross(T,np.eye(3)[np.argmin(abs(T),axis=1)]));B=np.cross(T,N)
    t=np.arange(5)*tau/5
    V=r*(N[:,None]*np.cos(t)[None,:,None]+B[:,None]*np.sin(t)[None,:,None])
    pts=np.stack([p[:,None]+V,e[:,None]+V],axis=1)
    fs=quads(2,5,True)[None]+10*np.arange(cnt)[:,None,None]
    mesh(n,pts,fs.reshape(-1,4),m)
def stitch(n,F,q,d,r=.53,pitch=4.5):
    sew(n,fmap(F,q,d),r,pitch)
def tile(n,F,Q,uv,m):
    objs=len(ext.objects)
    plate(n,F,Q,m,0,0,0,13)
    for o in list(ext.objects)[objs:]:
        g=o.data;v=np.empty(len(g.vertices)*3,'f');g.vertices.foreach_get('co',v)
        p=v.reshape(-1,3)*1000
        if BOTH:p[:,1]=abs(p[:,1])
        idx=np.empty(len(g.loops),'i');g.loops.foreach_get('vertex_index',idx)
        uv_layer(g,uv(p)[idx])
def printed(n,im,light=0,alpha=False):
    m=mat(n,.018,.095,.265,coat=.16,emit=light)
    t=m.node_tree;tex=t.nodes.new('ShaderNodeTexImage');tex.location=(-540,110)
    tex.image=im
    b=t.nodes.get('Principled BSDF')
    t.links.new(tex.outputs['Color'],b.inputs['Base Color'])
    if light:t.links.new(tex.outputs['Color'],b.inputs['Emission Color'])
    if alpha:t.links.new(tex.outputs['Alpha'],b.inputs['Alpha'])
    return m
@lru_cache(None)
def font(size,bold=False):
    return ImageFont.truetype('/usr/share/fonts/liberation/LiberationSans-'+('Bold' if bold else 'Regular')+'.ttf',size)
legends=Image.new('RGBA',(2048,2048),(242,242,237,0))
letters=ImageDraw.Draw(legends)
index={}
legendimg=bpy.data.images.new('Engraving',width=2048,height=2048,alpha=True)
ink=printed('Backlit engraving',legendimg,.46,True)
def label(F,x,y,d,text,h,w=None):
    if text not in index:
        k=len(index);u,v=256*(k%8)+128,64*(k//8)+32
        face=font(43,True)
        while face.getlength(text)>243:face=font(face.size-1,True)
        letters.text((u,v),text,fill=(243,245,240,255),font=face,anchor='mm')
        index[text]=(u,v,face.size)
    u,v,sz=index[text]
    w=w or h*254/(sz*.72)
    hh=h*62/(sz*.72)
    pos=F(x,y,d)
    a=unit(F(x+.1,y,d)-pos);b=unit(F(x,y+.1,d)-pos)
    if np.dot(np.cross(a,b),F(x,y,d+.1)-pos)<0:a=-a
    def uv(p):return np.column_stack(((u+(p-pos)@a*254/w)/2048,1-(v-(p-pos)@b*62/hh)/2048))
    tile('Etch • '+text,offset(F,d),box(x-w/2,y-hh/2,x+w/2,y+hh/2),uv,ink)
def pack_labels():
    im=pic('Control glyphs',legends)
    ink.node_tree.nodes.get('Image Texture').image=im
    bpy.data.images.remove(legendimg)
log('Finishes ready')
# Upholstery. Each sew line follows the compressed foam at the seam.
def rear_fit(p):
    x,y,z=p.T if p.ndim==2 else np.moveaxis(p,-1,0)
    # Take the outer rear cushion around both wheel tubs.
    w=ease(487,608,abs(y))*ease(860,650,z)
    stop=-962-.35*np.maximum(0,z-532)-.0016*np.maximum(0,z-597)**2
    gap=np.maximum(0,stop+113-x)
    return v3(x+w*(gap+113*np.expm1(-gap/113)),y,z)
def bolster(back,rear):
    name=('Rear' if rear else 'Front')+(' • backrest' if back else ' • cushion')
    yc=379 if rear else 390
    if back:
        h=598 if rear else 626
        z0=616 if rear else 561
        mid=spl([(0,114),(.29,124),(.54,126),(.7,116),(.82,104),(1,91)],'p')
        wide=spl([(0,229),(.2,246),(.48,252),(.68,238),(.85,223),(1,188)],'p')
        def base(u,v,d):
            t=v/h
            x=(-1068-212*t if rear else -71-198*t)+19*gauss(t-.26,.166)-12*gauss(t-.58,.18)
            return v3(x+d,yc+u,z0+v)
        rows=A([.146,.303,.463,.62,.751])*h
        depth=140 if rear else 128
    else:
        h=470 if rear else 503
        mid=spl([(0,157),(.2,144),(.67,128),(1,116)],'p')
        wide=spl([(0,231),(.18,248),(.52,252),(.76,245),(1,224)],'p')
        def base(u,v,d):
            t=v/h
            return v3((-708 if rear else 318)-v,yc+u,(666 if rear else 636)-62*t+10*gauss(t-.14,.21)+d)
        rows=A([.208,.38,.555,.73])*h
        depth=146 if rear else 142
    def wd(t):
        if rear:
            return (255+32*ease(.55,.1,t)-14*ease(.9,1,t)) if back else (284-35*ease(.4,1,t))
        return wide(t)
    def face(u,v,d):
        t=np.clip(v/h,0,1)
        a=abs(u);mi=mid(t)*(1.145 if rear else 1.)
        w=wd(t)
        rho=(a-mi)/(w-mi)
        if back:
            amp=(19+49*gauss(t-.37,.27)+23*gauss(t-.79,.15))*(.61 if rear else 1.)
            b=amp*(1.1*ease(-.1,.61,rho)-.54*ease(.64,1,rho))
            b+=7*(a/mi)**2*(1-ease(0,.84,rho))
            b-=6*gauss(rho-(.98-ease(.833,.56,t)*.98),.028)*(1-ease(.77,.96,rho))*ease(.48,.62,t)*ease(.94,.8,t)
        else:
            b=(24+27*gauss(t-.44,.35))*(.7 if rear else 1.)*(ease(-.14,.61,rho)-.51*ease(.6,1,rho))
            b+=6*gauss(t-.09,.085)
        b-=6.2*gauss(a-mi,4.3)+3.3*gauss(a-mi,13)
        for k,row in enumerate(rows):
            dy=v-row
            b-=(6.9 if k==(4 if back else 0) else 4.5)*(gauss(dy,3.3)+.47*gauss(dy,13.1))*(1-ease(-.085,.09,rho))
        b-=3.3*gauss(rho-.73,.029)*ease(.78,.59,t)
        b-=22*(gauss(t-.007,.045)+gauss(t-.996,.042))
        b-=14*gauss(rho-1,.09)
        # Blend the sculpt out towards the underside.
        p=base(u,v,d+b*ease(-depth,-18,d))
        return rear_fit(p) if rear else p
    def edges(t,s):
        w=wd(t)
        if rear:
            return -242.+(10*t if back else 4*t) if s==-1 else w
        return s*w
    def point(a,t,d):
        t=np.asarray(t)
        u=a*np.where(a<0,-edges(t,-1),edges(t,1))
        return face(u,h*t,d)
    # Variable width rolled edge, rounded corners, flat mounting back.
    def mapped(u,v,d):
        t=np.clip(v/h,0,1)
        return point(u/250,t,d)
    P=rect(0,h/2,500,h,66 if back else 54)
    plate(name,mapped,P,hide,0,depth,30,3.45,edge=hide,refine=3.6,div=8)
    for s in [-1,1]:
        t=span(.05,.947,166)
        mi=mid(t)*(1.145 if rear else 1.)
        seam=face(s*mi,t*h,1.35)
        sweep(name+' • channel',seam,1.19,seal,7)
        def pipe(r,d):
            return face(s*(mi+r*(wd(t)-mi)),t*h,d)
        if not rear or s==1:
            sweep(name+' • French seam',pipe(.73,.91),.94,leather,8)
            for a in [.702,.758]:sew(name+' • piping stitches',pipe(a,.9),.56)
        if back:
            t=span(.562,.743,78)
            mi=mid(t)*(1.145 if rear else 1.)
            def detail(delx):return face(s*(mi+(.98-ease(.833,.56,t)*.98)*(wd(t)-mi)+delx),t*h,.52)
            sweep(name+' • shoulder seam',detail(0),.97,leather,7)
            sew('Shoulder thread',detail(-3.1))
    for i,row in enumerate(rows):
        a=mid(row/h)*(1.145 if rear else 1.)-4
        u=span(-a,a,102)
        sweep(name+' • pleat',face(u,row,.81),1.19,leather,7)
        if i!=(4 if back else 0):
            for j in [-4,4]:sew('Pleat • topstitch',face(u,row+j,.65),.53)
    if not back:
        for a in [0,4.3,-4.3]:
            u=span(-.69,.69,103)
            path=point(u,np.zeros_like(u),-49+a)
            if a:sew('Apron sewing',path)
            else:sweep('Apron piping',path,1.3,seal,9)
def headrest(n,x,y,z,w,h,t):
    # Loft sections through the pad from left to right.
    q=outline(orient(oval(0,0,1,1,112,3.24),1.))
    def section(a):
        sc=(max(.00001,1-abs(a)**8))**.29
        sc-=.016*gauss(abs(a)-.899,.018)
        k,l=q.T*sc
        return v3(x+k*t/2-12*l+6*(1-a*a),y+a*w*.5*(1-.073*l),z+l*h/2)
    u=np.unique(np.r_[span(-1,1,81),span(-1,-.83,25),span(.83,1,25)])
    loftcap(n,[section(a)[::-1] for a in u],hide)
    for s in [-1,1]:
        sweep(n+' • welt',section(.899*s),.97,leather,8,True)
        for a in [.873,.932]:sew(n+' • thread',section(s*a),.55,closed=True)
        xx=x+8;yy=y+s*w*.272
        sweep(n+' • post',[(xx,yy,z-h/2-86),(xx,yy,z-h/2+22)],7.9,bright,24)
        bulbs(n+' • ferrule',(xx,yy,z-h/2-(28 if w==252 else 9)),(22,18,6),button,28,12)
def buckle(x,y,z,ang):
    f=plane((x,y,z),(cos(ang),0,-sin(ang)),Y,(sin(ang),0,cos(ang)))
    patch('Buckle • stalk',f,0,0,39,23,6,seal,-45,155,5)
    patch('Buckle • housing',f,0,0,66,38,8,button,0,76,4)
    patch('Buckle • recess',f,0,0,59,32,6,deep,.7,3,1)
    patch('Buckle • release',f,0,-5,51,18,4,red,3.5,5.7,2)
def front_hardware():
    for y in [178,602]:
        patch('Seat rail • foot',top,31,y,557,49,15,smoke,355,12,4)
        patch('Seat rail • track',top,31,y,493,47,8,black,393,41,5)
        patch('Seat rail • glide',top,29,y,438,33,4,smoke,409,21,3)
        for x in [-226,287]:
            disk('Seat rail • anchor',top,x,y,13,black,361,8,1)
            disk('Seat rail • bolt',top,x,y,7,smoke,364,6,1,6)
    patch('Seat frame',top,37,390,466,431,34,plastic,498,96,13)
    base=P=poly([(-230,449),(-206,636),(-171,691),(-120,688),(-55,584),(235,575),(294,533),(297,477),(253,443),(223,407),(-161,407)],36)
    plate('Seat • bolster valance',side,base,plastic,649,59,13)
    inset=poly([(-84,549),(184,550),(210,535),(230,477),(214,449),(-61,449),(-111,470),(-110,519)],19)
    plate('Seat • control cutout',side,inset,deep,650,5,2)
    plate('Seat • control panel',side,puff(inset,-3),button,651,5,3)
    for P in [poly([(57,474),(147,472),(140,508),(65,502)],11),poly([(15,467),(48,476),(29,535),(1,534)],9)]:
        plate('Seat • adjuster',side,P,black,665,16,4)
        plate('Seat • adjuster cap',side,puff(P,-2),alloy,669,6,3)
        plate('Seat • inlay',side,puff(P,-6),smoke,670,2,1)
    disk('Lumbar • surround',side,-57,497,35,black,658,9,3)
    disk('Lumbar • switch',side,-57,497,30,button,663,7,3)
    for ang in np.arange(4)*pi/2:
        u,v=cos(ang),sin(ang)
        plate('Lumbar • chevron',side,poly([(-57+a*u-b*v,497+a*v+b*u) for a,b in [(26,0),(19,4),(19,-4)]]),white,663.4,1,.1)
    buckle(7,125,733,.31)
    f=lambda u,v,d:v3(-228-.32*(v-587)-d+41*(u/213)**2,390+u,v)
    P=poly([(-173,553),(173,553),(201,653),(194,985),(163,1106),(76,1132),(-76,1132),(-163,1106),(-194,985),(-201,653)],68)
    plate('Back • shell',f,P,leather,2,66,19,12)
    Q=rect(0,804,326,386,39)
    plate('Back • hard insert',f,Q,plastic,9,26,13,13)
    # elastic diamond net across the map pocket
    rectp=rect(0,744,319,217,14)
    bead('Map pocket • binding',f,rectp,5.4,seal,18)
    for s in [-1,1]:
        for u in range(-350,351,19):
            l=LineString([(u,625),(u+s*122,860)]).intersection(rectp)
            if l.length>3:line('Map pocket • braid',f,list(l.coords),.93,button,17+s*.5,6,step=23)
    line('Map pocket • elastic',f,[(-153,854),(153,854)],5.9,button,19)
with pair():
    for rear in [False,True]:
        for back in [False,True]:bolster(back,rear)
    headrest('Front • head restraint',-306,390,1314,252,196,154)
    headrest('Rear • head restraint',-1286,392,1265,238,161,149)
    front_hardware()
    buckle(-999,157,674,.44)
    buckle(-999,191,674,.43)
# Middle place, folding rear armrest, pull tab and parcel shelf
midrear=plane((-1072,0,625),Y,(-.354,0,1),X)
patch('Centre place • lower',top,-941,0,481,290,50,hide,645,164,38)
patch('Centre place • back',midrear,0,291,291,595,40,hide,0,160,28)
patch('Armrest • closed',midrear,0,324,266,416,21,insert,14,63,15)
patch('Armrest • knee pad',midrear,0,64,264,130,19,hide,16,65,13)
patch('Armrest • release',midrear,0,522,47,24,7,leather,24,36,7)
headrest('Centre • head restraint',-1295,0,1250,210,119,124)
log('Seats built')
roof_arc=spl([(-1850,1560),(-1670,1578),(-1320,1607),(-970,1623),(-590,1629),(-300,1626),(-60,1611),(95,1588),(216,1551),(270,1527), (361,1478)])
def belt(u):return 1118-.045*u+.000003*u*u
edge_width=spl([(-2440,703),(-2330,693),(-2130,660),(-1930,620),(-1840,606),(-1690,603),(-1200,614),(-670,622),(-170,619),(36,614),(136,610),(216,613),(307,638),(493,688),(696,740),(819,765),(880,776),(983,791),(1160,801),(1410,803),(1610,797),(1810,782),(1880,773),(1970,759),(2090,730),(2200,692),(2300,642),(2410,565),(2510,482),(2610,390),(2720,280),(2830,170),(3000,0)],'a')
window=smoothpoly([(712,1100),(643,1092),(442,1099),(-42,1118),(-678,1146),(-1110,1166),(-1351,1181),(-1514,1214),(-1684,1252),(-1784,1277),(-1812,1299),(-1790,1347),(-1721,1430),(-1663,1482),(-1584,1512),(-1381,1545),(-988,1576),(-569,1588),(-252,1581),(-5,1557),(132,1524),(267,1458),(457,1322),(614,1187),(697,1119)],252)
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
def sideglass(x,z,d=0):
    h=z-belt(x)
    y=817-.309*h-.000213*h*h-.0000035*x*x-2.1*ease(-730,-1630,x)
    return v3(x,y+d,z)
top_z=spl([(178,1565),(235,1543),(304,1504),(455,1409),(618,1299),(756,1203),(880,1135),(975,1100)],'a')
# Follow the exterior around the glass and door apertures. Keep the seat
# frames, instrument panel and controls on their original hard points.
fit_trim=True
# Cabinet, trimmed wheel housings, parcel shelf and passenger cell.
patch('Carpet • passenger pan',top,-24,0,1860,1640,104,carpet,338,42,11,45)
patch('Carpet • rear subfloor',top,-1370,0,1030,1134,65,carpet,490,152,24,40)
patch('Carpet • seat riser',top,-955,0,494,1120,60,carpet,557,220,44,40)
patch('Cargo • deck',top,-1790,0,837,1144,52,carpet,768,88,20,36)
patch('Cargo • roller',top,-1515,0,140,1354,34,leather,1165,84,16,22)
cover=poly([(-1511,-691),(-1511,691),(-2022,676),(-2204,563),(-2220,0),(-2204,-563),(-2022,-676)],50)
plate('Cargo • shade',top,cover,carpet,1146,18,6,32)
patch('Cargo • pull',top,-2082,0,43,152,16,button,1149,14,5)
patch('Cargo • hatch trim',front,0,962,1326,442,47,plastic,-2162,49,17,30)
patch('Carpet • bulkhead',front,0,697,1590,750,55,carpet,788,76,23,41)
with pair():
    P=poly([(-675,171),(-675,617),(-601,685),(-487,685),(-484,558),(-274,558),(-274,673),(682,673),(773,583),(773,198),(569,175)],27)
    plate('Carpet • bound mat',top,P,carpet,346,9,3,35)
    bead('Carpet • edge',top,puff(P,-4),1.7,plastic,345.8)
    for x,length in [(138,745),(-678,432)]:
        patch('Sill • guard',top,x,754,length,125,39,button,383,54,13)
        patch('Sill • brushed inset',top,x,754,length-103,75,31,metal,385,5,2)
        patch('Sill • crease',top,x,754,length-148,35,16,smoke,386,2,1)
        patch('Sill • detail',top,x,754,length-160,32,14,alloy,386.7,2,.8)
    doorbase=poly([(-932,334),(803,334),(811,1090),(451,1081),(-926,1144),(-1318,1165),(-1975,1260),(-2176,1183),(-2198,837),(-1228,837),(-1120,808),(-967,696)],20)
    plate('Side wall • cavity',lambda x,z,d:v3(x,d-126*ease(-1380,-2070,x)-30*ease(410,600,x)*ease(960,1070,z),z),doorbase,plastic,804,42,12,24)
    Q=poly([(-1370,887),(-995,866),(-937,395),(-968,395),(-990,606),(-1060,743),(-1194,819),(-1369,856)],18)
    plate('Side wall • rear shoulder',side,Q,carpet,741,77,12,18)
    plate('Cargo • side pocket',side,poly([(-2169,838),(-1305,838),(-1235,1038),(-1411,1179),(-1906,1238),(-2169,1184)],25),velour,745,182,21,32)
    patch('Cargo • tub',side,-1654,627,854,392,35,carpet,564,38,15,35)
    patch('Cargo • tub sill',top,-1654,656,853,211,22,carpet,854,29,8,26)
# Apertures inside the existing glazing
sky=rect(-575,0,1533,845,114)
header=poly([(-1819,-586),(183,-584),(296,-309),(334,0),(296,309),(183,584),(-1819,586)],20)
ceiling=lambda x,y,d:roof(x,y,-d)
plate('Headlining • shell',ceiling,header.difference(sky),velour,67,49,18,18,div=6)
bezel('Roof • blind guide',ceiling,sky,[(21,23),(11,26),(5,43),(0,55),(-5,54),(-8,14),(21,14),(21,23)],seal,step=9)
patch('Roof • moonroof bridge',ceiling,-707,0,54,899,12,plastic,36,24,7)
def jamb(x,z,d):return sideglass(x,z,-d-123*ease(-1430,-2080,x))
with pair():
    support=poly([(-2095,1202),(-2100,1297),(-1872,1501),(-1643,1557),(-1263,1593),(-866,1609),(-367,1610),(39,1580),(217,1522),(573,1303),(826,1129),(818,1042),(-1380,1122)],20)
    inner=puff(window,-37)
    plate('Glass • inner surround',jamb,support.difference(inner),velour,87,47,16,11,div=5)
    bead('Glass • flocked lip',jamb,inner,7,seal,34,12,step=6)
    bead('Glass • weatherstrip',jamb,puff(inner,4),5.8,button,57,12,step=7)
    plate('Sail • trim',jamb,poly([(472,1114),(502,1244),(543,1235),(692,1105)],13),plastic,78,53,11,10)
    plate('Sail • tweeter',jamb,poly([(490,1131),(508,1221),(627,1127)],13),seal,81,8,4,8)
    for i in range(10):
        x=507+10*i
        line('Sail • slots',jamb,[(x,1141),(x,1199-6*i)],.95,deep,82,6)
    plate('B pillar • upper',jamb,poly([(-515,1574),(-349,1574),(-272,1086),(-439,1092)],23),velour,101,76,15)
    plate('B pillar • guide',jamb,poly([(-452,1459),(-382,1462),(-340,1210),(-412,1208)],26),plastic,106,21,6)
    plate('C pillar • trim',jamb,poly([(-1393,1155),(-1256,1541),(-1171,1541),(-1283,1151)],18),velour,90,68,12)
    # Swept front roof pillars, blended into the windscreen surround.
    Atrim=lambda u,v,d:windscreen(u,v,-d)
    patch('A pillar • trim',Atrim,564,337,45,642,24,velour,81,60,18,10)
    line('A pillar • welt',Atrim,[(551,67),(551,622)],4.1,seal,19,12)
    q=span(47,626,76)
    p=windscreen(574,q,-62)
    a=sideglass(855-q,top_z(880-q)-33,-53)
    grid('A pillar • return',[p,a],velour,flip=True)
    # Close the longitudinal lining between the cantrail and the headliner.
    x=span(-1813,194,177)
    p=roof(x,564,-61);a=sideglass(x,p[:,2]-4,-71)
    grid('Roof • edge',[p,(p+a)/2-[0,0,3],a],velour)
    # Tailgate post returns
    patch('D pillar • trim',plane((-2158,0,1171),Y,(.994,0,1),X),589,174,157,356,33,velour,63,89,20,14)
    for xx in [-909,-54]:
        for xx1 in [xx-86,xx+86]:
            patch('Roof • grab hinge',ceiling,xx1,521,57,51,13,plastic,74,18,6)
        path=path2([(xx-86,523,71),(xx-85,517,99),(xx-71,510,112),(xx,505,113),(xx+71,510,112),(xx+85,517,99),(xx+86,523,71)],59)
        sweep('Roof • grab handle',ceiling(*path.T),13,plastic,16,up=Y,aspect=1.21)
    F=plane((195,0,1492),(-.96,0,.28),Y,(-.28,0,-.96))
    patch('Roof • visor',F,0,333,163,416,30,velour,12,34,11)
    patch('Roof • vanity cover',F,3,331,112,233,12,plastic,14,13,4)
    patch('Roof • vanity inset',F,3,331,103,224,9,velour,16,5,2)
    patch('Roof • clip',F,-63,165,29,41,10,button,16,24,6)
# Mirror, sensor and overhead console
patch('Roof • top rail',lambda u,v,d:windscreen(u,v,-d),0,637,1188,49,19,velour,68,54,12)
patch('Roof • sensor pack',lambda u,v,d:windscreen(u,v,-d),0,586,174,116,24,plastic,71,60,12)
sweep('Mirror • stalk',[(429,0,1479),(395,0,1441),(321,0,1410)],16,button,28)
mirror=mat('Electrochromic silver',(.245,.255,.265),.985,.061)
F=plane((322,0,1400),(.102,.995,0),(.08,0,1),(-1,.103,.08))
Q=poly([(-126,-32),(126,-32),(114,31),(69,35),(-69,35),(-114,31)],17)
plate('Mirror • housing',F,Q,button,6,49,6)
plate('Mirror • frame',F,puff(Q,-1.45),black,8,6,2)
plate('Mirror • silver',F,puff(Q,-4),mirror,8.7,3,.9)
for i in [-17,17]:patch('Mirror • key',F,i,-34,13,7,3,seal,-1,11,2)
F=plane((193,0,1505),-X,Y,-Z)
P=poly([(-144,-95),(-161,0),(-144,95),(41,105),(75,75),(75,-75),(41,-105)],35)
plate('Roof console • bezel',F,P,black,16,47,12)
plate('Roof console • pad',F,puff(P,-11),plastic,19,14,6)
for s in [1,-1]:
    Q=poly([(-112,s*78),(-108,s*26),(-53,s*24),(-8,s*81)],11)
    plate('Roof console • recess',F,puff(Q,4),black,22,9,4)
    plate('Roof console • optic',F,Q,pearl,25,8,4)
    for j in range(11):
        line('Roof console • prism',F,[(-101,32*s+j*4*s),(-62+3.35*j,32*s+j*4*s)],1.12,alloy,25,7)
    for j in range(6):line('Roof console • microphone',F,[(21+j*4,25*s),(21+j*4,69*s)],1.1,deep,19,7)
for j in range(3):patch('Roof console • switch',F,-70+j*36,0,32,27,6,button,24,9,3)
for y in [0]:
    patch('Roof • courtesy',ceiling,-1491,y,83,148,22,plastic,73,13,5)
    patch('Roof • lens',ceiling,-1491,y,53,119,15,pearl,76,10,4)
log('Passenger cell built')
# Sculpted door cards. Dimensions along the swage measured from the trailing edge.
def door(rear):
    x0,w=(-1270,840) if rear else (-283,1035)
    def F(u,v,d):
        x=x0+u*w/1000
        z=belt(x)+v
        y=752+12*gauss(v+335,142)-d
        return v3(x,y,z)
    def T(u,v,d):return v3(x0+u*w/1000,v,d+belt(x0+u*w/1000))
    shape=[(0,13),(1000,13),(997,-730),(439,-777),(379,-720),(369,-525),(307,-410),(185,-331),(0,-302)] if rear else [(0,13),(1000,13),(1000,-720),(0,-750)]
    shell=poly(shape,38)
    pocket=poly([(385,-398),(939,-377),(923,-493),(843,-600),(585,-625),(514,-587)],45) if rear else poly([(270,-404),(935,-397),(897,-533),(733,-608),(448,-632)],57)
    plate('Door • card',F,shell.difference(pocket),plastic,12,32,13,19)
    plate('Door • pocket liner',F,puff(pocket,9),deep,-24,12,6,21)
    bead('Door • pocket roll',F,pocket,5,plastic,11)
    plate('Door • shoulder',F,poly([(0,15),(995,14),(984,-146),(84,-153),(0,-140)],24),leather,30,49,14)
    line('Door • glass sweep',T,[(18,753),(981,753)],7,seal,12)
    for a in [-9,-13]:stitch('Door • double seam',F,[(x,a) for x in span(23,976,38)],30.3)
    # Sloping trim fin and grab recess
    if rear:
        trim=[(44,-49),(896,-46),(962,-66),(951,-134),(156,-134),(78,-114)]
    else:
        trim=[(48,-145),(123,-101),(291,-66),(524,-48),(926,-42),(886,-139)]
    P=poly(trim,29)
    def brush(u,v,d):return F(u,v,d+8.5*gauss(v+83,39))
    plate('Door • trim bed',F,puff(P,4),black,34,19,3)
    plate('Door • aluminium sweep',brush,P,metal,35,19,4,9)
    line('Door • bright undercut',F,[(106,-143),(310,-142),(769,-139),(893,-135)],2.6,bright,35)
    base=-214 if rear else -136
    Q=poly([(564+base,-136),(645+base,-51),(896+base,-48),(841+base,-134)],22)
    plate('Door • release bezel',F,puff(Q,4),alloy,46,14,4)
    plate('Door • release recess',F,Q,deep,47,9,3)
    plate('Door • release handle',F,poly([(579+base,-126),(610+base,-102),(743+base,-108),(792+base,-95),(760+base,-125)],9),alloy,60,14,4)
    line('Door • handle polish',F,[(612+base,-103),(745+base,-108),(784+base,-98)],1.84,bright,59)
    for j in range(2):
        u=809+base+j*28;v=-111+j*39
        plate('Door • central lock',F,poly([(u-42,v-18),(u+17,v-18),(u+41,v+18),(u-17,v+18)],7),button,51,6,2)
        patch('Door • lock icon',F,u,v-2,8,6,1.5,white,51.5,1,.2)
        sweep('Door • lock loop',arc(F,u,v+1,2.94,-.2,pi+.4,51.6,11),.61,white,6)
    # Soft inner field, piping and curved arm support
    P=poly([(28,-163),(927,-152),(905,-381),(345,-424),(251 if rear else 23,-308)],40)
    plate('Door • insert',F,P,dashmat,24,23,9,16)
    for v in [-205,-210]:
        stitch('Door • swage stitch',F,path2([(41,v),(372,v+12),(726,v+14),(882,v-19)]),24.5,.45)
    arm=poly([(258 if rear else 42,738),(855 if rear else 675,742),(845 if rear else 675,704),(757 if rear else 589,657),(396 if rear else 155,655),(241 if rear else 47,681)],46)
    def pad(u,v,d):return T(u,v,d+26*ease(370,795,u)+7*gauss(v-690,41))
    plate('Door • armrest base',pad,arm,plastic,-368,56,17,11)
    plate('Door • upholstered armrest',pad,arm,hide,-340,47,16,9)
    for z in [-362,-367]:
        q=segment(looped(outline(arm)),6)
        sew('Door • armrest sewing',fmap(pad,q,z),.55)
    def switchpack(pad,x,single):
        Q=rect(x,699,139 if single else 272,68,20)
        plate('Door • switch surround',pad,Q,smoke,-338,11,4,7)
        plate('Door • window well',pad,puff(Q,-3),button,-337,8,4,7)
        for u in ([x+25] if single else [x-94,x-35]):
            for v in ([699] if single else [684,714]):
                patch('Door • rocker',pad,u,v,46,23,5,black,-332,9,2,7)
                patch('Door • rocker edge',pad,u+16,v,4,19,1,alloy,-331,3,1,5)
                plate('Door • window mark',pad,ring(rect(u,v,11,8,2),1.25),white,-331.31,1,.13,5)
        if not single:
            disk('Door • mirror selector',pad,x+80,699,25,smoke,-333,9,2)
            disk('Door • mirror arrows',pad,x+80,699,22,button,-331,8,3)
            for a in np.arange(4)*pi/2:
                disk('Door • mirror pip',pad,x+80+16*cos(a),699+16*sin(a),1.56,white,-330,1.2,.4,10)
            patch('Door • fold button',pad,x+20,699,32,47,5,black,-333,9,3)
    if rear:
        switchpack(pad,667,True)
    else:
        global BOTH,SUFFIX
        BOTH=False
        SUFFIX='.L'
        switchpack(pad,303,False)
        SUFFIX='.R'
        switchpack(lambda u,v,d:pad(u,v,d)*[1,-1,1],338,True)
        BOTH=True
        SUFFIX=''
        # Arched, stitched pull
        q=path2([(457,680,-361),(504,678,-322),(579,676,-263),(606,680,-216),(617,704,-204),(615,734,-211)],78)
        p=pad(*q.T)
        sweep('Door • pull',p,22,leather,28,up=Y,aspect=.83)
        for dy in [0,4]:
            sew('Door • pull stitching',p-[0,19,.0]+[0,0,dy],.52)
        P=poly([(497,-689),(799,-676),(938,-591),(904,-701),(780,-729),(428,-745)],24)
        plate('Door • woofer',F,P,seal,16,12,4)
        for k in range(65):
            u=447+7.3*k
            q=LineString([(u,-746),(u+40,-584)]).intersection(puff(P,-3))
            if q.length>3:line('Door • grille',F,list(q.coords),1,deep,16.4,6)
        patch('Door • puddle light',F,223,-713,71,16,6,pearl,14,8,3)
    disk('Door • lock pin seat',T,51,742,12,button,16,6,1)
    disk('Door • lock pin',T,51,742,6.4,smoke,27,15,2)
def web(n,q,width,row=False):
    path=path2(q,87)
    t=unit(np.gradient(path,axis=0))
    v=unit(np.cross(t,X if row else Y))
    normal=np.cross(v,t)
    u=span(-width/2,width/2,13)
    strip=path[:,None]+u[None,:,None]*v[:,None]+(u[None,:,None]/width)**2*3*normal[:,None]
    grid(n,strip,beltmat)
    for j in [0,-1]:sweep(n+' • selvage',strip[:,j],.93,leather,7)
def tongue(f):
    patch('Restraint • slider',f,0,0,75,27,7,plastic,4,10,3)
    line('Restraint • slot',f,[(-24,4),(24,4)],2.4,seal,4)
    P=poly([(-23,-11),(-11,-20),(-11,-47),(11,-47),(11,-20),(23,-11)],3)
    plate('Restraint • tongue',f,P.difference(rect(0,-32,13,19,2)),alloy,3,5,1)
with pair():
    door(False);door(True)
    patch('B pillar • lower',side,-353,724,149,784,34,plastic,771,92,16)
    patch('B pillar • foot',side,-357,512,182,371,24,plastic,718,41,13)
    patch('Front belt • loop',jamb,-392,1346,84,52,16,plastic,127,31,8)
    web('Front belt • shoulder',[(-389,599,1346),(-369,627,1212),(-343,657,981),(-315,672,770),(-219,679,431)],48)
    tongue(plane((-335,655,928),X,Z,-Y))
    patch('Rear belt • guide',front,610,1205,94,38,10,button,-1260,94,7)
    web('Rear belt • shoulder',[(-1290,610,1211),(-1206,611,1178),(-1157,621,1085),(-1050,630,908),(-1003,646,775),(-975,660,620)],49,True)
    tongue(plane((-1018,631,902),Y,Z,X))
patch('Centre • upper belt guide',front,184,1190,78,39,12,plastic,-1243,77,9)
web('Centre • shoulder',[(-1387,183,1194),(-1290,187,1202),(-1242,190,1198),(-1184,180,1120),(-1087,175,884),(-1022,181,704),(-1078,184,635)],48,True)
tongue(plane((-1045,176,868),Y,Z,X))
log('Door trims and restraints ready')
fit_trim=False
# Original instrument artwork and navigation graphics
def screens():
    W,H=1584,564
    im=Image.new('RGB',(W,H),'#11151c')
    g=ImageDraw.Draw(im)
    g.rounded_rectangle((10,13,107,549),21,'#24252c')
    g.rounded_rectangle((10,16,107,112),16,'#794335')
    for i,t in enumerate(['NAV','FM','TEL','CAR','APP']):
        y=61+105*i
        g.text((58,y+22),t,font=font(21,True),anchor='mm')
        if i==0:g.polygon([(58,y-33),(41,y),(58,y-7),(75,y)],'#ffffff')
        if i==1:
            for k in range(6):g.line((41+k*7,y-11-k%3*7,41+k*7,y-8+k%3*7),'#ffffff',4)
        if i==2:g.rounded_rectangle((48,y-32,68,y),4,outline='white',width=3)
        if i==3:g.rounded_rectangle((34,y-24,82,y-3),5,outline='white',width=3)
        if i==4:
            for k in range(4):
                x=42+19*(k%2);z=y-30+19*(k//2)
                g.rectangle((x,z,x+10,z+10),'#ffffff')
    g.text((133,34),'MAP',font=font(23,True),anchor='lm')
    g.text((1546,34),'LTE     4G     18.5°     10:24',font=font(24),anchor='rm')
    for i in range(5):g.line((1222+7*i,44,1222+7*i,40-i*5),'#ffffff',4)
    chart=Image.new('RGB',(643,474),'#c4c9cc')
    b=ImageDraw.Draw(chart)
    for j in range(10):
        x=int(rng.integers(0,620));y=int(rng.integers(0,466))
        b.ellipse((x,y,x+43,y+30),'#b3c5b4')
    for s in [-1,1]:
        for j in range(-9,23):
            x=j*42+int(rng.integers(-8,8))
            if s==1:b.line((x,0,x+97,267,x+196,490),'#e1e4e0',6)
            else:b.line((0,x+68,334,x-40,655,x-212),'#e4e5df',6)
    def road(q,c,w):
        b.line(q,'#8e8e96',w+5,joint='curve');b.line(q,c,w,joint='curve')
    road([(-2,425),(147,371),(267,278),(405,220),(488,161),(665,119)],'#fffdf7',11)
    road([(36,-1),(204,176),(266,274),(337,507)],'#fffdf7',14)
    road([(302,-2),(325,92),(435,286),(596,488)],'#fffdf7',12)
    road([(613,-5),(506,131),(424,225),(388,303),(343,380),(237,511)],'#f3c88b',17)
    road([(-3,84),(260,125),(404,143),(668,276)],'#fffdf7',11)
    b.line([(-1,464),(206,394),(271,371),(356,358),(581,294),(661,296)],'#6791b3',15)
    for x,y,t in [(73,90,'Park'),(197,402,'Civic Center'),(434,92,'Market St'),(87,256,'Mission'),(517,348,'3rd St')]:b.text((x,y),t,font=font(17,True),fill='#616974',anchor='mm')
    b.ellipse((280,177,370,267),'#ecd0b0','#95796a',4)
    b.ellipse((292,189,358,255),'#775447','white',5)
    b.polygon([(325,197),(344,242),(325,232),(306,242)],'white')
    im.paste(chart,(126,64))
    for i,(t,sub) in enumerate([('MEDIA','FM   101.7'),('COMMUNICATION','Connect device')]):
        y=65+i*245
        g.rounded_rectangle((793,y,1567,y+228),8,'#21232b')
        g.line((807,y+5,1545,y+5),'#b9c6cf',4)
        g.text((825,y+33),t,font=font(21,True),anchor='lm')
        g.text((834,y+137),sub,font=font(32),anchor='lm',fill='#dee2e7')
        g.ellipse((1384,y+43,1532,y+191),'#141924','#80544c',3)
        if not i:
            for k,h in enumerate([6,23,15,39,13,21,6]):g.line((1410+k*16,y+117-h,1410+k*16,y+117+h),'#edc5ac',5)
        else:
            g.rounded_rectangle((1436,y+73,1480,y+162),8,outline='#dadfe4',width=6)
            g.ellipse((1455,y+149,1461,y+155),'#dadfe4')
    nav=printed('Navigation LCD',pic('Navigation',im),.78)
    im=Image.new('RGB',(1824,646),'#060b11');g=ImageDraw.Draw(im)
    for i in range(254,0,-2):
        g.rounded_rectangle((900-2*i,324-i,924+2*i,324+i),i,fill=(9,39-int(i*.099),54-int(i*.14)))
    for k in range(9):
        g.line((611+k*77,453,846+k*18,152),'#445361',3)
    for y in [217,263,312,379,434]:
        g.line((637,y,1180,y),'#445361',3)
    g.line((920,456,920,311,805,272,871,143),'#a99b8a',5)
    g.polygon([(911,313),(936,368),(911,359),(886,368)],'#e39267','white',4)
    for j in range(2):
        x=525+774*j
        s=j*2-1
        for r,c,w in [(291,'#4b555b',8),(274,'#e0ddda',4),(254,'#c27152',3)]:
            g.arc((x-r,313-r,x+r,313+r),94 if not j else -85,265 if not j else 85,c,w)
        for i in range(41):
            a=radians(-80+i*4);z=313-268*sin(a);u=x+s*268*cos(a)
            d=21 if i%5==0 else 10
            g.line((u,z,u-s*d*cos(a),z+d*sin(a)),'#ffdcca',4)
            if i%5==0:
                g.text((x+s*212*cos(a),313-212*sin(a)),str(i//5 if j else i*6),font=font(23,True),anchor='mm')
        g.text((x,297),'P' if j else '0',font=font(101),anchor='mm')
        g.text((x,367),'COMFORT' if j else 'km/h',font=font(23,True),anchor='mm')
        g.line((x+s*52,578,x+s*83,486),'#ff763c',9)
    for x,t in [(453,'464 km'),(819,'+18.5°C'),(1101,'10:24'),(1428,'1832 km')]:
        g.text((x,563),t,font=font(25),anchor='mm')
    inner=im.resize((1742,527),Image.Resampling.LANCZOS)
    im=Image.new("RGB",(1824,646),"#060b11");im.paste(inner,(41,63))
    return nav,printed('Instrument LCD',pic('Instruments',im),.91)
nav,cluster=screens()
def lcd(n,F,P,m,depth):
    x,y,r,t=P.bounds
    pos=F(x,y,depth)
    a=(F(r,y,depth)-pos);b=(F(x,t,depth)-pos)
    def uv(p):return np.column_stack(((p-pos)@a/(a@a),(p-pos)@b/(b@b)))
    tile(n,offset(F,depth),P,uv,m)
log('Displays drawn')
# Instrument panel. Developed across the car from a closed, rolled section.
def dash():
    def form(y,x,z):
        amp=gauss((y-378),188)**1.45
        return v3(x-49*(abs(y)/760)**2-19*amp,y,z-21*(abs(y)/760)**4)
    ys=span(-760,760,205)
    def station(y):
        a=np.exp(-abs((y-375)/202)**2.85)
        rear=840-67*(abs(y)/760)**2
        sec=[(rear,663),(795,664),(679,665),(597,668),(562,689),(524,766),(509,819),(496,863),(496,907),(504+62*a,937),(516+70*a,987),(519+69*a,1033+36*a),(518-4*a,1063+57*a),(519-31*a,1073+68*a),(531-32*a,1087+69*a),(564-27*a,1096+69*a),(645,1103+49*a),(740,1104+22*a),(849,1109+10*a),(971,1115),(1010,1090),(986,1055),(895,991),(rear+26,857),(rear+12,705)]
        # Retract the dash corners to follow the curvature of the screen.
        q=path2(sec,117,True)
        x,z=q.T
        x=x-133*ease(774,1011,x)*(abs(y)/760)**2
        return form(y,x,z)
    # Section runs clockwise as viewed in X,Z.
    loftcap('Dashboard • padded fascia',[station(y) for y in ys],dashmat)
    for x,z in [(573,1098),(581,1099)]:
        a=np.exp(-abs((ys-375)/202)**2.85)
        sew('Dashboard • brow stitching',form(ys,x-20*a,z+68*a),.7,5.2)
    for y in [-323,323]:
        def F(u,v,d):
            w=v+y
            a=np.exp(-abs((w-375)/202)**2.85)
            return form(w,794+u,1102+15.6*a+.045*u+d)
        P=rect(0,0,36,487,16)
        plate('Defroster • grille',F,P,button,7,31,3,16)
        for i in [-10,-5,0,5,10]:line('Defroster • slot',F,[(i,-219),(i,219)],1.4,deep,7)
    F=lambda u,v,d:form(-u,491+.075*(v-924)-d,v)
    P=poly([(-702,859),(-677,882),(-488,890),(-302,881),(-199,872),(-160,830),(306,815),(362,853),(690,861),(725,833),(718,810),(339,789),(238,711),(144,686),(-147,686),(-218,724),(-359,809),(-691,820)],25)
    plate('Dashboard • cross rail',F,P,plastic,21,72,14,15)
    # softly radiused passenger airbag pad and glovebox
    P=poly([(228,814),(567,831),(688,818),(635,683),(555,653),(164,663)],38)
    plate('Glovebox • shadow',F,P,deep,-14,99,13)
    plate('Glovebox • lid',F,puff(P,-4),plastic,-10,74,10)
    Q=poly([(284,741),(298,767),(445,770),(401,736),(298,733)],10)
    plate('Glovebox • recess',F,Q,deep,-7,8,4)
    patch('Glovebox • latch',F,333,750,78,27,8,button,-2,9,4)
    disk('Glovebox • barrel',F,319,750,8,smoke,.5,5,1)
    line('Glovebox • key slot',F,[(314,750),(324,750)],1.1,deep,1.2)
    Q=poly([(152,1058),(534,1058),(598,1091),(687,1081),(723,995),(704,886),(353,871),(288,916),(212,951),(155,963)],25)
    plate('Dashboard • airbag wrap',F,Q,dashmat,4,52,23,13,div=7)
    path=path2([(182,1037),(317,1038),(477,1037),(528,1044),(566,1064),(623,1069)])
    stitch('Dashboard • airbag seam',F,path,4.2,.65)
    P=poly([(-178,985),(200,985),(243,979),(303,928),(349,881),(332,850),(-161,842),(-224,893)],17)
    plate('Dashboard • fillet bed',F,puff(P,3.4),black,31,55,6)
    plate('Dashboard • brushed inlay',F,P,metal,35,26,6)
    line('Dashboard • finisher',F,[(-663,852),(-438,854),(-208,857),(261,854),(330,856),(556,862),(689,871)],3.35,smoke,33,12)
    line('Dashboard • highlight',F,[(331,862),(549,867),(695,876)],1.52,bright,22)
    # Outer blade vents, precise curved surround, separate vane tabs
    for s in [1,-1]:
        G=lambda u,v,d:F(s*u,v,d)
        Q=poly([(555,876),(578,952),(620,1036),(656,1034),(696,972),(716,877)],19)
        plate('Outboard register • pocket',G,puff(Q,4),black,28,55,10)
        plate('Outboard register • silver',G,Q,alloy,34,15,7)
        plate('Outboard register • insert',G,puff(Q,-9),plastic,36,9,4)
        P=poly([(573,908),(612,993),(666,993),(697,908)],9)
        plate('Outboard register • throat',G,P,deep,37.6,5,2)
        for j in range(6):
            z=918+13*j;a=582+5.7*j;b=689-4.8*j
            line('Outboard register • vane',G,[(a,z),(b,z)],2.4,button,40)
            line('Outboard register • vane lip',G,[(a,z+.5),(b,z+.5)],.84,smoke,42)
        patch('Outboard register • slider',G,639,957,36,10,4,button,47,10,3)
        patch('Outboard register • slider trim',G,639,958,34,4,1,bright,48,3,.8)
        patch('Outboard register • thumbwheel',G,642,895,52,12,5,black,39,6,2)
        for i in range(9):line('Outboard register • rib',G,[(626+4*i,892),(626+4*i,898)],.95,smoke,39.8,6)
        for j in range(3):line('Demister • outlet',G,[(621+j*2,1003+j*7),(659-j*4,1003+j*7)],2.15,deep,36.2)
    Q=poly([(-703,835),(-534,835),(-564,758),(-672,759)],19)
    plate('Lighting • bezel',F,Q,seal,32,63,9)
    plate('Lighting • keypad',F,puff(Q,-8),button,36,8,4)
    disk('Lighting • knob base',F,-619,795,31,black,42,10,3)
    disk('Lighting • knob trim',F,-619,795,24,alloy,52,12,3)
    disk('Lighting • knob',F,-619,795,22,button,55,6,2)
    patch('Lighting • detent',F,-619,796,8,33,3,smoke,61,11,3)
    for i,t in enumerate(['0','A','D']):label(F,-639+i*20,823,37,t,5)
    for x in [-664,-574]:
        for z in [781,808]:
            patch('Lighting • key',F,x,z,27,21,6,button,39,7,2)
            line('Lighting • symbol',F,[(x-4,z),(x+4,z)],.8,white,40)
    # Digital binnacle
    G=plane((519,373,1029),-Y,(.16,0,.987),(-.987,0,.16))
    P=poly([(-183,-59),(-197,15),(-165,58),(-108,82),(67,85),(152,62),(191,19),(173,-58),(118,-77),(-143,-77)],30)
    plate('Cluster • hood lining',G,puff(P,19),leather,4,137,14,13)
    plate('Cluster • inner reveal',G,puff(P,8),button,11,28,6)
    plate('Cluster • lens',G,P,black,15,8,5)
    lcd('Cluster • TFT',G,puff(P,-6),cluster,15.65)
    q=path2([(-209,-22),(-208,46),(-144,96),(-55,119),(56,120),(125,102),(197,55),(211,-24)],95)
    t=span(0,1,len(q))
    sweep('Cluster • hood',fmap(G,q,33),11+5*np.sin(t*pi),dashmat,22,up=X,aspect=1.8)
    strip=[fmap(G,q,31),fmap(G,q+[0,12],11),fmap(G,q+[0,13],-36),fmap(G,q+[0,4],-107)]
    grid('Cluster • eyebrow return',strip,leather)
    # Long widescreen, raked on a plinth
    G=plane((432,-7,1082),-Y,(.128,0,.992),(-.992,0,.128))
    patch('Display • support',G,0,-61,347,34,12,plastic,-2,138,11)
    patch('Display • housing',G,0,0,326,128,14,button,4,57,8)
    patch('Display • edge',G,0,0,322,125,11,smoke,6,6,2)
    patch('Display • glass',G,0,0,319,122,10,black,7.8,4,1.8)
    lcd('Display • navigation',G,rect(0,0,301,105,4),nav,8.4)
    patch('Display • foot',G,0,-63,334,8,3,smoke,12,32,2)
dash()
def stack():
    # Slight cant toward the driver's chair
    F=plane((421,0,925),(-.045,-.999,0),(.186,-.008,.983),(-.981,.044,.186))
    P=poly([(-202,-4),(-169,-107),(-135,-181),(-94,-196),(102,-196),(143,-175),(179,-100),(201,-5),(164,46),(-166,46)],24)
    plate('Centre • upholstered surround',F,P,plastic,9,187,16)
    plate('Centre • main stack',F,puff(P,-12),black,16,46,9)
    Q=poly([(-202,1),(-169,47),(167,47),(204,1),(168,-49),(-166,-49)],16)
    plate('Centre • vent housing',F,puff(Q,4.6),button,38,57,8)
    plate('Centre • vent bezel',F,Q,alloy,46,26,5,8)
    plate('Centre • gloss insert',F,puff(Q,-10),black,46.6,8,3)
    bead('Centre • polished lip',F,puff(Q,-9.5),1.7,bright,47,10)
    for s in [-1,1]:
        G=lambda u,v,d:F(s*u,v,d)
        P=poly([(37,-7),(37,25),(157,25),(175,7),(157,-11),(45,-11)],7)
        plate('Centre vent • detail',G,puff(P,3),alloy,50,9,2)
        plate('Centre vent • throat',G,P,deep,51,6,2)
        for z in [-5,6,17]:line('Centre vent • vane',G,[(45,z),(155,z)],2.2,button,54)
        for i in range(4):line('Centre vent • vertical',G,[(61+25*i,-8),(61+25*i,22)],1.5,seal,52)
        patch('Centre vent • tab',G,108,6,33,12,5,button,60,9,3)
        patch('Centre vent • tab trim',G,108,7,35,4,1,smoke,61,5,1)
        patch('Centre vent • slide',G,41,6,9,35,4,alloy,58,8,2)
        for j in range(5):line('Centre vent • knurl',G,[(38,-3+j*5),(44,-3+j*5)],.84,smoke,58)
        patch('Centre • upper key',G,15,26,25,18,4,button,49,6,2)
        for j in range(3):
            u=65+j*25
            patch('Centre • key',G,u,-26,24,17,3,button,49,5,2)
            for k in range(3):line('Centre • icon',G,[(u-5+4*k,-29),(u-3+4*k,-24)],.66,white,49.5,6)
    line('Centre • hazard',F,[(-22,21),(-16,31),(-10,21),(-22,21)],1.33,ruby,50,8)
    sweep('Centre • safety',arc(F,15,25,5,.2,pi*1.8,50,18),1,amber,7)
    label(F,0,0,48,'AUTO',7)
    patch('Centre • vent keys',F,0,-27,98,17,5,metal,51,6,2)
    for j in range(-2,3):
        patch('Centre • rocker',F,j*19,-26,18,13,2,alloy,52,4,1)
        disk('Centre • dot',F,j*19,-26,1.57,button,52.35,1,.1,12)
    for row,z in enumerate([-83,-132]):
        w=168-row*16
        P=poly([(-w,z+19),(w,z+19),(w-16,z-20),(-w+16,z-20)],10)
        plate('Stack • polished surround',F,P,smoke,27,19,4)
        plate('Stack • fascia',F,puff(P,-2),button,29,6,3)
        bank=(['MODE','1','2','3','4','5','6','7','8','<','>'] if row==0 else ['MAX','AUTO','+','A/C','–','SYNC','REAR'])
        step=19 if row==0 else 23
        for j,t in enumerate(bank):
            u=(j-(len(bank)-1)/2)*step+(14 if not row else 0)
            patch('Stack • selector',F,u,z,step-1,20,3,black,31.4,4,1.5)
            label(F,u,z,31.82,t,4.2 if len(t)>1 else 5.2)
        for u in ([-114] if not row else [-109,109]):
            disk('Stack • dial collar',F,u,z,17,black,32,9,3)
            disk('Stack • dial',F,u,z,13,smoke,46,17,2)
            disk('Stack • diamond cut edge',F,u,z,12.6,alloy,47,4,1)
            disk('Stack • switch',F,u,z,10.4,button,48,4,1)
            if row:
                label(F,u,z,48.45,'20.0°',4.41)
                for c,ang in [(cyan,pi),(ruby,0)]:sweep('Stack • temperature scale',arc(F,u,z,14.8,ang-.76,ang+.76,34),.82,c,6)
            else:
                sweep('Stack • power',arc(F,u,z,5,2.1,7.3,48.5,28),.75,white,6)
                line('Stack • on',F,[(u,z+2),(u,z+7)],.65,white,48.5,6)
            for j in range(32):
                a=j*tau/32
                p=u+13*cos(a);q=z+13*sin(a)
                sweep('Stack • flute',[F(p,q,34),F(p,q,44)],.49,alloy,5)
        label(F,-w+22,z,30,'MENU' if row==0 else 'OFF',4.8)
        label(F,w-23,z,30,'BAND' if not row else 'A/C',4.2)
    patch('Centre • disc slot',F,0,-163,177,6,2,deep,26,26,1)
    patch('Centre • pull',F,0,-190,142,13,5,metal,21,76,4)
stack()
log('Dash ready')
pulse=A([(61,254),(148,247),(168,224),(184,258),(206,194),(226,274),(255,110),(278,291),(298,181),(318,261),(332,220),(350,258),(362,247),(451,254),(365,262),(349,282),(332,248),(315,298),(300,233),(275,393),(253,191),(228,339),(204,234),(186,290),(165,246),(153,262)])
def steering():
    F=plane((229,371,956),-Y,(.327,0,.945),(-.945,0,.327))
    # Steering column shroud and clock spring
    patch('Column • casing',F,0,-7,160,136,40,plastic,-83,235,22)
    disk('Column • bellows',F,0,0,71,seal,-60,58,9)
    for d in [-77,-69,-62]:disk('Column • fold',F,0,0,74,button,d,5,2)
    disk('Column • boss',F,0,0,59,button,-28,44,8)
    def rim(a,b,d=0):
        radius=168+1.4*np.sin(a)
        thumb=np.exp(-((np.abs(np.cos(a))-.949)/.046)**2)*ease(.06,.28,np.sin(a))
        rr=17.9+3.8*thumb+1.25*np.cos(2*a)+d
        r=radius+rr*np.cos(b)-4.9*thumb
        return F(r*np.cos(a),r*np.sin(a),rr*1.053*np.sin(b))
    t=np.arange(320)*tau/320;b=np.arange(44)*tau/44
    grid('Wheel • wrapped rim',rim(t[:,None],b),leather,True,True,True)
    for a in [.829,pi-.829,pi+.954,tau-.954]:
        sweep('Wheel • join',rim(a,b,.14),.77,seal,8,True)
    for a,b0 in [(0.2,pi-.2),(pi+.21,1.436*pi),(1.56*pi,tau-.21)]:
        q=span(a,b0,150)
        sweep('Wheel • return seam',rim(q,pi-.384,.24),.76,button,8)
        for k in [.224,.526]:
            sew('Wheel • cross stitch',rim(q,pi-k,.42),.55,4.44,m=smoke)
    for s in [-1,1]:
        # Curved steering controls and cast spoke insert
        G=lambda u,v,d:F(u*s,v,d-11+11*ease(71,153,u))
        P=poly([(26,35),(69,32),(134,24),(151,46),(169,20),(159,-49),(110,-47),(62,-68),(30,-94)],18)
        plate('Wheel • thumb rest',G,P,leather,.4,36,11,7,div=6)
        P=poly([(55,26),(119,21),(149,15),(155,3),(149,-32),(97,-43),(59,-52)],12)
        plate('Wheel • spoke cap',G,P,alloy,7,16,4,5)
        P=poly([(77,17),(134,13),(141,1),(136,-27),(81,-39),(85,-15)],8)
        plate('Wheel • button bed',G,P,black,8.3,6,2,5)
        names=[('RES','SET'),('+','LIM'),('−','CANCEL')] if s<0 else [('+','MODE'),('–','TEL'),('VOL','OK')]
        for j,row in enumerate(names):
            for k,text in enumerate(row):
                u=98+26*k;v=8-15*j+k*(j*1.55-1)
                patch('Wheel • switch',G,u,v,24,13.6,3.2,button,10.5,4,1.77,5)
                label(G,u,v,11,text,3.48 if len(text)>=3 else 4.8)
        for x in range(6):
            u=92+3*x
            line('Wheel • roller ribs',G,[(u,-3),(u,-10)],.46,smoke,11,6)
        # Flanking paddles, indicators, wiper stalks
        Q=poly([(47,-27),(83,-20),(97,-49),(115,-44),(126,52),(104,63),(85,9),(50,10)],9)
        plate('Column • paddle',G,Q,button,-47,12,5)
        plate('Column • paddle edge',G,puff(Q,-2),alloy,-44,6,3)
        label(G,111,43,-43,'+' if s>0 else '–',7)
        q=path2([(44,-3,-117),(109,14,-120),(144,23,-88),(190,30,-83)],39)
        sweep('Column • stalk',G(*q.T),10,button,20)
        patch('Column • stalk grip',G,166,29,66,34,13,button,-67,37,8,6)
        patch('Column • stalk switch',G,190,29,16,34,5,plastic,-66,38,4,5)
        label(G,158,29,-66.5,'AUTO' if s>0 else 'BC',5)
        line('Column • stalk icon',G,[(155,37),(165,39),(168,37)],.73,white,-66)
    Q=poly([(-91,-43),(-54,-81),(-37,-158),(37,-158),(54,-81),(91,-43),(48,-27),(-49,-27)],15)
    plate('Wheel • lower spoke',F,Q,leather,-4,35,12,8,div=5)
    Q=poly([(-27,-56),(27,-56),(14,-151),(-14,-151)],6)
    plate('Wheel • satin blade',F,Q,alloy,2,18,4,6)
    plate('Wheel • blade flute',F,poly([(-7,-68),(7,-68),(0,-139)],3),metal,3,3,.83)
    # Crown soft pad and concentric piping
    def horn(u,v,d):return F(u,v,d+5.5-.00123*(u*u+v*v))
    H=oval(0,1,74,72,116,2.27)
    plate('Wheel • airbag shadow',horn,puff(H,5),seal,10,64,18,6,div=7)
    plate('Wheel • airbag',horn,H,leather,19,37,13,5,div=8)
    sew('Wheel • horn sewing',fmap(horn,outline(puff(H,-13.8)),19.11),.52,3.79,closed=True)
    for s in [1,-1]:
        line('Wheel • horn mark',horn,[(s*41,11),(s*45,11),(s*49,14),(s*49,6),(s*45,9),(s*41,9)],.72,seal,19.36,6)
    label(horn,0,-45,19.36,'AIRBAG',3.42)
    # Supplied Richter insignia in raised metal and two inset enamel arcs
    disk('Crest • recess',horn,0,0,29.6,seal,20.2,6,1,104)
    disk('Crest • bezel',horn,0,0,27.9,alloy,23.1,5,2,112)
    disk('Crest • enamel',horn,0,0,24.9,black,23.84,3,.83,112)
    bead('Crest • diamond cut',horn,oval(0,0,25.6,25.6,116),.63,bright,23.2)
    for s,m in [(1,cyan),(-1,ruby)]:
        a=span(.172,pi-.172,72)
        q=np.vstack((np.column_stack((175*np.cos(a),175*s*np.sin(a))),np.column_stack((156*np.cos(a[::-1]),156*s*np.sin(a[::-1])))))*.121
        plate('Crest • enamel arc',horn,poly(q),m,24.5,1,.27,2)
    p=poly((pulse-[255.3,254.6])*[.121,-.121])
    plate('Crest • waveform',horn,p,alloy,24.93,1.5,.15,1.8)
    plate('Crest • polished relief',horn,puff(p,-.17),bright,25.05,.38,.09,1.8)
steering()
def pedals():
    for x,y,z,w,h,angle in [(674,340,468,102,71,.34),(664,207,449,53,193,.307),(671,566,449,83,222,.527)]:
        F=plane((x,y,z),-Y,(sin(angle),0,cos(angle)),(-cos(angle),0,sin(angle)))
        patch('Pedal • foot',F,0,0,w,h,13,seal,0,29,5)
        patch('Pedal • rim',F,0,0,w-5,h-5,9,alloy,2,5,2)
        if h<100:
            sweep('Brake • arm',[(x+14,y,z),(714,y,603),(767,y,711)],11,smoke,12,up=Y,aspect=1.51)
            patch('Brake • rubber',F,0,0,w-11,h-11,7,button,5,7,3)
            for i in range(-3,4):
                for j in range(-2,3):
                    plate('Brake • tread',F,poly([(11*i+a,j*10+b) for a,b in [(0,5),(5,0),(0,-5),(-5,0)]],1),seal,6.5,3,1)
        else:
            for i in [-1,1]:patch('Pedal • inlay',F,i*w*.183,0,w*.246,h-26,5,seal,5,7,2.5)
            patch('Pedal • pivot',F,0,-h/2+5,w+10,22,4,plastic,-6,78,4)
pedals()
log('Driving controls ready')
# Tunnel. Longitudinal and transverse radii blended along each rolled edge.
def tunnel():
    profile=spl([(-520,584),(-475,636),(-382,660),(-166,658),(-57,646),(46,638),(187,641),(342,657),(456,707),(601,772),(770,778)],'p')
    def width(x):return 119+63*ease(210,597,x)-21*gauss(x+52,83)+20*ease(-222,-404,x)
    def tray(x,y,d):
        return v3(x,y*width(x)/128,profile(x)+d)
    # upholstered cheeks and carpeted bridge
    patch('Tunnel • carpet',top,164,0,1237,304,48,carpet,476,148,26,24)
    P=poly([(-464,362),(-468,584),(-427,635),(-194,655),(-28,631),(308,635),(509,734),(778,728),(778,337)],32)
    def cheek(x,z,d):return v3(x,width(x)+d+24*ease(593,443,z),z)
    with pair():
        plate('Tunnel • side wrap',cheek,P,leather,6,38,15,16)
        Q=poly([(-344,449),(353,449),(559,636),(668,719),(493,691),(363,637),(-337,596)],32)
        plate('Tunnel • inset',cheek,Q,plastic,8,21,8,16)
        q=path2([(-311,589),(-20,577),(219,598),(319,610),(432,647),(503,688)])
        stitch('Tunnel • side stitch',cheek,q,8.3)
    patch('Tunnel • crown',tray,50,0,994,259,40,plastic,-4,219,21,11)
    P=poly([(-100,-113),(385,-116),(478,-94),(496,93),(385,116),(-100,113)],23)
    plate('Tunnel • lacquer',tray,P,black,3,42,8,10)
    bead('Tunnel • contour',tray,puff(P,-4),2.1,smoke,3)
    Q=rect(329,0,214,195,14)
    plate('Tunnel • sliding cover',tray,Q,deep,6,16,5,9)
    for x in span(232,423,32):patch('Tunnel • tambour',tray,x,0,5.97,185,2.3,button,8,7,1.5,10)
    for x,s in [(239,1),(410,-1)]:
        q=path2([(x,-66),(x+s*9,-47),(x+s*11,0),(x+s*9,47),(x,66)],39)
        sweep('Tunnel • grab lip',fmap(tray,q,10),3.8,alloy,12)
    # Top control panel, viewed from the driver
    F=plane((94,0,645),-Y,X,Z)
    P=rect(0,0,208,237,24)
    plate('Tunnel • console bezel',F,P,alloy,1.79,33,3)
    plate('Tunnel • console panel',F,puff(P,-4),smoke,3.9,14,6)
    patch('Selector • gate',F,-32,14,74,174,14,black,5,9,4)
    patch('Selector • well',F,-32,20,53,112,17,deep,6.1,6,3)
    for i,txt in enumerate(['P','R','N','D']):
        label(F,-31+i*9,-57,6.4,txt,5.4)
    line('Selector • track',F,[(-38,-38),(-38,-54),(-47,-54),(-47,-47)],.77,white,6.2,8)
    disk('Selector • park indicator',F,-31,-65,1.45,cyan,6.7,1.3,.34,12)
    for i,txt in enumerate(['OFF','SPORT','COMFORT','ECO PRO','AUTO H']):
        patch('Selector • switch',F,-82,74-i*34,33,32,5,button,7,9,3)
        label(F,-82,74-i*34,7.65,txt,3.5)
    # Sculpted automatic selector: faceted dark glass crown, machined spine
    L=plane((113,31,650),-Y,X,Z)
    def ringat(z,x,w,r):
        p=outline(oval(0,x,w,r,72,3.35))
        return fmap(L,p,z)
    sec=[(1,0,16,21),(12,0,19,24),(42,-3,16,23),(77,-7,19,27),(94,-9,26,39),(111,-4,27,38),(123,0,25,34),(130,-1,18,25),(134,-1,10,16),(135,-1,1,1)]
    loftcap('Selector • handle',[ringat(*q) for q in sec],black)
    for s in [-1,1]:
        q=path2([(s*14,-15,9),(s*14,-19,47),(s*19,-31,82),(s*23,-34,105),(s*24,-21,119),(s*23,5,125),(s*21,24,117)],59)
        sweep('Selector • silver rail',L(*q.T),2.28,alloy,10)
    G=plane((71,31,748),-Y,(.1,0,1),(-1,0,.1))
    patch('Selector • park switch',G,0,0,27,18,5,button,7.1,14,3)
    label(G,0,0,7.6,'P',8.4)
    patch('Selector • top inlay',L,0,1,26,36,10,smoke,134.7,9,3)
    label(L,0,0,135.6,'K3',7)
    # Rotary controller, shortcut key bank and parking brake
    disk('Controller • recess',F,52,19,40,black,6,13,3)
    disk('Controller • base',F,52,19,36,button,14,12,3)
    disk('Controller • knurled ring',F,52,19,34.6,alloy,26,13,1.3,92)
    for j in range(86):
        a=j*tau/86
        u=52+34.6*cos(a);v=19+34.6*sin(a)
        sweep('Controller • knurl',[F(u,v,16),F(u,v,24)],.66,metal,5)
    disk('Controller • turn ring',F,52,19,33.1,bright,27,3,1)
    disk('Controller • touchpad',F,52,19,30.9,button,27.8,4,1.4)
    for a in [0,pi*.5,pi,pi*1.5]:
        disk('Controller • tick',F,52+27*cos(a),19+27*sin(a),.94,white,28.2,1,.24,9)
    for x,y,txt in [(28,77,'MEDIA'),(69,77,'NAV'),(28,-39,'BACK'),(69,-39,'OPTION'),(28,-74,'MENU'),(69,-74,'TEL')]:
        patch('Controller • shortcut',F,x,y,39,25,6,button,8,9,2.5)
        label(F,x,y,8.4,txt,4.17)
    patch('Brake • parking',F,-33,-87,54,23,5,black,9,12,4)
    patch('Brake • chrome pull',F,-33,-96,50,6,2,alloy,12,6,2)
    label(F,-33,-85,9.4,'(P)',6.6)
    # Padded storage lid. Double-needle flat seam and release.
    patch('Console • storage',top,-232,0,366,224,31,plastic,692,172,21,14)
    patch('Console • lid gap',top,-238,0,353,217,40,seal,706,21,7)
    def pad(x,y,d):return v3(x,y,750+d+13*gauss(x+234,192)-.00048*y*y+11*ease(-89,-316,x))
    Q=rect(-226,0,373,242,52)
    plate('Console • padded armrest',pad,Q,hide,0,62,26,8,div=7)
    for k in [27,31]:
        q=segment(looped(outline(puff(Q,-k))),6)
        sew('Console • lid seam',fmap(pad,q,.21),.58)
    patch('Console • release',front,0,703,72,16,5,smoke,-40,24,3)
    # Rear outlets, louvres and USB recess
    G=plane((-460,0,637),-Y,(.345,0,.94),(-.94,0,.345))
    P=poly([(-140,-52),(-108,69),(108,69),(140,-52)],26)
    plate('Rear register • case',G,P,plastic,0,168,16)
    Q=poly([(-112,-38),(-97,34),(97,34),(112,-38)],12)
    plate('Rear register • bezel',G,Q,alloy,3,9,3)
    plate('Rear register • throat',G,puff(Q,-5),deep,4,7,2)
    for s in [-1,1]:
        for k in range(5):line('Rear register • vane',G,[(11*s,-27+12*k),((102-2*k)*s,-27+12*k)],2.39,button,8,9)
        patch('Rear register • tab',G,54*s,-4,39,10,4,smoke,14,9,3)
    patch('Rear register • wheel',G,0,-2,23,62,5,plastic,10,8,3)
    patch('Rear register • thumb roller',G,0,-2,12,41,4,black,12,9,3)
    for i in range(7):line('Rear register • rib',G,[(-4,-15+4*i),(4,-15+4*i)],.94,smoke,12.5,6)
    G=plane((-469,0,527),-Y,Z,-X)
    patch('Rear register • socket',G,0,0,173,61,17,button,1,14,5)
    for x in [-36,36]:
        patch('Rear register • USB bezel',G,x,0,22,12,5,smoke,2,6,1)
        patch('Rear register • USB',G,x,0,16,7,3,deep,2.8,4,.95)
tunnel()
log('Console built')
pack_labels()
def save(name,dist,loc,angle):
    for area in bpy.context.screen.areas:
        if area.type=='VIEW_3D':
            sp=area.spaces.active
            sp.region_3d.view_distance=dist
            sp.region_3d.view_location=Vector(loc)
            sp.region_3d.view_rotation=Vector(angle).to_track_quat('-Z','Y')
            sp.region_3d.view_perspective='PERSP'
            sp.clip_start=.003
            sp.lens=24 if name=='interior' else 58
            sp.shading.color_type='MATERIAL'
            sp.shading.studio_light='paint.sl'
            sp.overlay.show_overlays=False
    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT/(name+'.blend')),compress=True)
if stage=='deliver': save('interior',.532,(.356,0,1.012),(1,0,-.32))
def source(file,name):
    with bpy.data.libraries.load(str(ROOT/file),link=False) as (a,b):
        assert name in a.collections
        b.collections=[name]
    return b.collections[0]
def assembly():
    outer=source('exterior.blend','Exterior')
    scene.collection.children.link(outer)
    wheels=bpy.data.collections.new('Wheels')
    scene.collection.children.link(wheels)
    master=source('wheel_unit.blend','Wheel')
    # Four linked mesh instances, with the passenger side mirrored.
    for ax,x,y in [('F',1432,797),('R',-1432,802)]:
        for side,s in [('L',1),('R',-1)]:
            for src in master.objects:
                obj=src.copy()
                obj.name=ax+side+' • '+src.name
                wheels.objects.link(obj)
                obj.matrix_world=Matrix.Translation((x*.001,y*s*.001,.37)) @ Matrix.Diagonal((1,s,1,1)) @ src.matrix_world
    sources=list(master.objects)
    bpy.data.collections.remove(master)
    for src in sources:bpy.data.objects.remove(src,do_unlink=True)
    bpy.context.view_layer.update()
    log('Assembly ready',len(bpy.data.objects))
@contextmanager
def glb_stream():
    """Use Blender's loop triangles for textured n-gons before tangent calculation.
    Only transient export buffers are triangulated. Keep shared instances and
    authored normals. Saved assets and all source data blocks stay untouched.
    """
    converted={}
    restore=[]
    try:
        for obj in scene.objects:
            src=obj.data
            if not src.uv_layers:continue
            if src not in converted:
                lengths=np.empty(len(src.polygons),dtype=np.int32)
                src.polygons.foreach_get('loop_total',lengths)
                if not np.any(lengths>4):continue
                src.calc_loop_triangles()
                buf=bpy.data.meshes.new(src.name+' • triangles')
                nt=len(src.loop_triangles)
                faces=np.empty(nt*3,'i')
                loops=np.empty(nt*3,'i')
                mi=np.empty(nt,'i')
                src.loop_triangles.foreach_get('vertices',faces)
                src.loop_triangles.foreach_get('loops',loops)
                src.loop_triangles.foreach_get('material_index',mi)
                buf.from_pydata([v.co[:] for v in src.vertices],[],faces.reshape(-1,3).tolist(),shade_flat=False)
                for m in src.materials:buf.materials.append(m)
                buf.polygons.foreach_set('material_index',mi)
                for layer in src.uv_layers:
                    st=np.empty(len(src.loops)*2,'f')
                    layer.data.foreach_get('uv',st)
                    buf.uv_layers.new(name=layer.name).data.foreach_set('uv',st.reshape(-1,2)[loops].ravel())
                ns=np.empty(len(src.loops)*3,'f')
                src.corner_normals.foreach_get('vector',ns)
                buf.normals_split_custom_set(ns.reshape(-1,3)[loops].tolist())
                buf.update()
                converted[src]=buf
            restore.append((obj,src))
            obj.data=converted[src]
        bpy.context.view_layer.update()
        yield
    finally:
        for o,src in restore:o.data=src
        for temp in converted.values():bpy.data.meshes.remove(temp)

if stage!='solo':
    assembly()
    if stage=='deliver':
        save('car',7.56,(-.066,0,.86),(-5.6,-6.7,-1.85))
        with glb_stream():
            bpy.ops.export_scene.gltf(filepath=str(ROOT/'car.glb'),export_format='GLB',export_image_format='AUTO',export_apply=False,export_yup=True,export_tangents=True,export_hierarchy_full_collections=True)
        log('Export done')
