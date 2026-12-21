from math import *
import bpy,bmesh,sys,os,random
from mathutils import Vector,Quaternion
import numpy as np
from pathlib import Path
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
OUT = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
OUT.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc=bpy.context.scene
sc.unit_settings.system='METRIC'
sc.render.engine='CYCLES'
p=bpy.context.preferences.addons['cycles'].preferences
p.compute_device_type='OPTIX'
p.get_devices()
for d in p.devices:d.use=d.type=='OPTIX'
assert any(d.use for d in p.devices)
sc.cycles.device='GPU'
sc.cycles.samples=24
sc.cycles.use_denoising=True
sc.cycles.max_bounces=6
sc.view_settings.view_transform='AgX'
sc.view_settings.look='AgX - Medium High Contrast'
sc.render.resolution_percentage=100
bpy.context.preferences.filepaths.save_version=0
wh=bpy.data.collections.new('Wheel')
sc.collection.children.link(wh)
wh['track_gauge_mm']=1435
wh['wheelbase_mm']=1650
wh['tread_diameter_mm']=635
wh['datum']='X forward, Y left, Z up. Tread contact Z=0, flange tip Z=-0.0235 m.'
# Tileable mill scale, oxide and lathe grain. Pack the same albedo maps into both formats.
N=512
rand=np.random.default_rng(1429)
def field(k,l=None):
    if l is None:l=k
    a=rand.normal(size=(l,k))
    def interp(n):
        f=np.arange(N)*n/N;i=f.astype(int);t=f-i
        return i,(i+1)%n,t*t*(3-2*t)
    i,j,x=interp(k); u,v,y=interp(l)
    f=a[:,i]*(1-x)+a[:,j]*x
    return (f[u].T*(1-y)+f[v].T*y).T
dust=field(4)*.52+field(10)*.39+field(32)*.25+field(96)*.12
pit=field(512)
oxide=np.clip((dust+pit*.25-1.06)*1.65,0,1)
grain=field(3,512)*.50+field(1,512)*.55+field(5,120)*.32+pit*.16
M={}
def finish(k,label,hexcol,met,rough,wear=.9,spun=False):
    mat=bpy.data.materials.new('Truck | '+label);M[k]=mat;mat.use_nodes=True
    nd=mat.node_tree.nodes;links=mat.node_tree.links; bs=nd.get('Principled BSDF')
    rgb=np.array([int(hexcol[i:i+2],16)/255 for i in (0,2,4)])
    mat.diffuse_color=(*np.power(rgb,2.2),1)
    mat.metallic=bs.inputs['Metallic'].default_value=met
    mat.roughness=bs.inputs['Roughness'].default_value=rough
    bs.inputs['Base Color'].default_value=mat.diffuse_color
    if not wear:return
    if spun:
        col=(1+wear*(grain*.123+dust*.025))[:,:,None]*rgb
    else:
        col=(1+wear*(dust*.091+pit*.045))[:,:,None]*rgb
        col+=(oxide*wear)[:,:,None]*([.075,-.034,-.071] if rgb[0]<.44 else [-.11,-.186,-.214])
    img=bpy.data.images.new('Truck • '+label,N,N,alpha=False)
    vals=np.ones((N,N,4),dtype='f');vals[:,:,:3]=np.clip(col,0,1)
    img.pixels.foreach_set(vals.ravel());img.update();img.pack()
    tex=nd.new('ShaderNodeTexImage');tex.image=img;tex.location=(-640,340)
    links.new(tex.outputs[0],bs.inputs['Base Color'])
    height=(grain*.046 if spun else (pit*.074+dust*.24-oxide*.21))*wear
    grad=np.stack([np.roll(height,1,ax)-np.roll(height,-1,ax) for ax in (1,0)]+[np.ones_like(height)],axis=-1)
    vals[:,:,:3]=.5+.5*grad/np.linalg.norm(grad,axis=-1,keepdims=True)
    normal=bpy.data.images.new('Normal • '+label,N,N,alpha=False)
    normal.colorspace_settings.name='Non-Color'; normal.pixels.foreach_set(vals.ravel());normal.update();normal.pack()
    detail=nd.new('ShaderNodeTexImage');detail.image=normal;detail.location=(-645,-40)
    bump=nd.new('ShaderNodeNormalMap');bump.location=(-230,-40)
    links.new(detail.outputs[0],bump.inputs['Color']);links.new(bump.outputs[0],bs.inputs['Normal'])
finish('iron','Cast iron • graphite','393837',.53,.44,1.15)
finish('frame','Frame • seasoned gray','545350',.49,.43,1.1)
finish('paint','Baked enamel • ash','85827e',.34,.365,.66)
finish('spring','Tempered steel','756e65',.84,.258,.78)
finish('hub','Oil seal • gunmetal','494744',.69,.34)
finish('fast','Heat blued fasteners','85817b',.74,.306,.72)
finish('rim','Faced steel','b7aca1',.88,.251,1.02,True)
finish('rail','Rail burnish','c5bfb7',.935,.196,.8,True)
finish('dark','Manganese • black','302e2b',.45,.51)
finish('block','Sintered brake lining','604a3a',.32,.63,1.3)
finish('seal','Rubber and packing','211f1d',.035,.66,0)
finish('oil','Oiled brass','a27b49',.76,.31,.7)
finish('rod','Piston chrome','b2aeaa',.9,.18,0)
finish('seam','Recesses','161514',.22,.59,0)
# Each part is a manifold group in millimetres, with its own useful editing pivot.
V=Vector;X=V((1,0,0));Y=V((0,1,0));Z=V((0,0,1))
parts=[]
def part(name,origin):
    global pivot,key,verts,faces,slots,uvs
    pivot=V(origin);key=name;verts=[];faces=[];slots=[];uvs=[]
def done():
    me=bpy.data.meshes.new(key)
    me.from_pydata(verts,[],faces);me.update()
    idx=list(dict.fromkeys(slots))
    for m in idx:me.materials.append(M[m])
    me.polygons.foreach_set('material_index',np.array([idx.index(k) for k in slots],dtype='i'))
    uv=me.uv_layers.new(name='Mill grain')
    for poly,coords in zip(me.polygons,uvs):
        if coords is None:
            a,b,c=map(abs,poly.normal)
            i,j=(0,1) if c>=max(a,b) else ((0,2) if b>=a else (1,2))
            coords=[(verts[h][i]*3.55+(len(parts)*.366)%1,verts[h][j]*3.55+(len(parts)*.177)%1) for h in poly.vertices]
        for h,t in zip(poly.loop_indices,coords):uv.data[h].uv=t
    bm=bmesh.new();bm.from_mesh(me); bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
    for f in bm.faces:f.smooth=len(f.verts)<6
    for e in bm.edges:e.smooth=e.calc_face_angle(pi)<.57
    assert all(e.is_manifold for e in bm.edges),key
    bm.to_mesh(me);bm.free();me.update()
    ob=bpy.data.objects.new(key,me);wh.objects.link(ob);ob.location=pivot*.001
    parts.append(ob)
    return ob
def solid(v,f,m,b=0,uv=None):
    offset=len(verts)
    if b:
        bm=bmesh.new()
        vv=[bm.verts.new(p) for p in v]
        for face in f:bm.faces.new([vv[i] for i in face])
        bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
        bmesh.ops.bevel(bm,geom=list(bm.edges),offset=b,segments=4 if b>=4 else 3,clamp_overlap=True,profile=.52,affect='EDGES')
        bm.verts.index_update()
        v=[tuple(a.co) for a in bm.verts];f=[[p.index for p in a.verts] for a in bm.faces];bm.free()
    verts.extend(tuple((V(p)-pivot)*.001) for p in v)
    faces.extend([tuple(i+offset for i in a) for a in f])
    slots.extend([m]*len(f) if isinstance(m,str) else m)
    uvs.extend(uv if uv is not None else [None]*len(f))
def extr(poly,a,d,m,b=0):
    n=len(poly); v=[V(p)+V(d)*t for t in (-a/2,a/2) for p in poly]
    f=[tuple(range(n)),tuple(range(n,n*2))]+[(i,(i+1)%n,(i+1)%n+n,i+n) for i in range(n)]
    solid(v,f,m,b)
def plate(poly,y,w,m,b=0):extr([(x,y,z) for x,z in poly],w,Y,m,b)
def box(c,d,m,b=1):
    x,y,z=c;i,j,h=[a*.5 for a in d]
    plate([(x-i,z-h),(x+i,z-h),(x+i,z+h),(x-i,z+h)],y,d[1],m,b)
def beam(a,b,w,h,m,r=2,axis=Y):
    a=V(a);b=V(b);u=(b-a).normalized();n=u.cross(axis).normalized();t=n.cross(u)
    extr([a+n*h/2,b+n*h/2,b-n*h/2,a-n*h/2],w,t,m,r)
def basis(d):
    d=V(d).normalized()
    u=d.cross(Z if abs(d.z)<.95 else Y).normalized()
    return u,d.cross(u)
def turn(c,d,pr,m,n=64,turned=False,lobes=0):
    # Axial distance and radius, closed radial section
    u,v=basis(d);d=V(d).normalized();c=V(c);ps=[];rows=[];f=[];ma=[];uv=[]
    for t,r in pr:
        row=[]
        for i in range(n if r else 1):
            a=tau*i/n;row.append(len(ps))
            rr=r+(lobes*max(0,(r-122)/28)*(.5+.5*cos(8*a))**4 if r else 0)
            ps.append(c+d*t+(u*cos(a)+v*sin(a))*rr)
        rows.append(row)
    dist=0
    for j,row in enumerate(rows):
        k=(j+1)%len(rows);adj=rows[k]
        if len(row)==len(adj)==1:continue
        length=hypot(pr[j][0]-pr[k][0],pr[j][1]-pr[k][1])
        for i in range(n):
            a=i/n;h=(i+1)/n
            p=[row[i%len(row)],row[(i+1)%len(row)],adj[(i+1)%len(adj)],adj[i%len(adj)]]
            tx=[(a,dist/109),(h,dist/109),(h,(dist+length)/109),(a,(dist+length)/109)]
            if len(row)==1:p.pop(0);tx.pop(0)
            if len(adj)==1:p.pop();tx.pop()
            f.append(p);ma.append(m[j] if isinstance(m,list) else m)
            uv.append(tx if turned and ma[-1] in ('rail','rim') else None)
        dist+=length
    solid(ps,f,ma,uv=uv)
def cyl(c,d,r,l,m,b=1,n=48):
    h=l*.5;t=min(b,h*.8,r*.4)
    pr=[(-h,0),(-h,r-t),(-h+.3*t,r-.3*t),(-h+t,r),(h-t,r),(h-.3*t,r-.3*t),(h,r-t),(h,0)] if t else [(-h,0),(-h,r),(h,r),(h,0)]
    turn(c,d,pr,m,n)
def rod(a,b,r,m,be=1,n=32):
    a=V(a);b=V(b);cyl((a+b)*.5,b-a,r,(b-a).length,m,be,n)
def bolt(c,d,r,mat='fast',wash='hub'):
    c=V(c);d=V(d)
    cyl(c+d*r*.10,d,r*1.23,r*.24,wash,r*.055,32)
    cyl(c+d*r*.55,d,r,r*.72,mat,r*.115,6)
def rivet(c,d,r,m='paint'):
    turn(c,d,[(-1,0),(-1,r),(.1*r,r),(.32*r,r*.89),(.52*r,r*.67),(.648*r,r*.38),(.68*r,0)],m,32)
def pipe(points,r,m,n=16):
    a=list(map(V,points));vs=[];fs=[]
    for i,p in enumerate(a):
        d=(a[min(i+1,len(a)-1)]-a[max(i-1,0)]).normalized()
        u=basis(d)[0] if not i else (u-d*u.dot(d)).normalized();v=d.cross(u)
        vs.extend(p+r*(cos(j*tau/n)*u+sin(j*tau/n)*v) for j in range(n))
        if i:
            for j in range(n):
                h=i*n+j;k=i*n+(j+1)%n;fs.append((h,k,k-n,h-n))
    fs.extend([tuple(range(n)),tuple(range(len(vs)-n,len(vs)))])
    solid(vs,fs,m)
def spring(a,b,r,wire,turns,mat='spring'):
    a=V(a);d=V(b)-a;u,v=basis(d)
    steps=round(48*turns)
    pipe([a+d*t+ (u*cos(t*tau*turns)+v*sin(t*tau*turns))*r for t in (i/steps for i in range(steps+1))],wire,mat,20 if wire>6 else 12)
def arc(x,y,z,s,r1,r2,w,angle,m,b=1):
    poly=[(x+s*r*cos(t*angle/20),z+r*sin(t*angle/20)) for r,o in [(r1,1),(r2,-1)] for t in range(-20*o,21*o,o)]
    plate(poly,y,w,m,b)
R=317.5;A=825
for t,ax in [(1,'Forward'),(-1,'Aft')]:
    x=A*t
    part(ax+' • axle and pressed seats',(x,0,R))
    cyl((x,0,R),Y,57,1614,'iron',4,80)
    for s in (-1,1):
        for a,r,l,m in [(622,72,99,'hub'),(662,83,28,'fast'),(682,91,18,'iron'),(487,66,21,'spring')]:
            cyl((x,s*a,R),Y,r,l,m,2)
    done()
    for s,side in [(1,'L'),(-1,'R')]:
        pre=ax+' '+side+' • ';d=Y*s;c=V((x,0,R))
        part(pre+'635 mm tyre and flange',(x,s*751,R))
        pr=[(690,264),(690,325),(691,333),(694,338),(698,341),(703,341),(707,339),(710,335),(713,329),(717.5,323),(721,320),(725,318.2),(730,317.5),(741,317.5),(761,317.5),(782,317.5),(796,317.5),(801,316),(805,312),(805,306),(806,304),(807,301),(807,262),(806,259),(804,257),(801,257),(799,255),(722,255),(715,258),(693,258)]
        turn(c,d,pr,['rail' if 11<=j<=16 else 'rim' if 18<=j<=24 or 3<=j<=10 else 'hub' for j in range(len(pr))],192,True)
        ob=done();ob['gauge_face_y_mm']=s*717.5;ob['rolling_radius_mm']=R
        part(pre+'Dished wheel centre',(x,s*751,R))
        turn(c,d,[(684,57),(684,111),(687,119),(692,123),(710,126),(720,135),(730,159),(733,182),(733,202),(730,219),(721,238),(704,248),(701,255),(709,259),(795,259),(802,255),(802,249),(800,246),(795,244),(780,240),(771,233),(765,222),(761,210),(761,189),(764,177),(771,160),(784,149),(801,145),(811,138),(811,57)],'frame',160)
        turn(c,d,[(803,256),(803,259),(805,259),(805,256)],'dark',160)
        turn(c,d,[(765,110),(765,147),(774,150),(801,150),(806,148),(808,143),(808,110)],'hub',192,False,22)
        for i in range(8):
            p1=c+V((cos(i*pi/4)*147,808*s,sin(i*pi/4)*147))
            bolt(p1,d,14.8)
        done()
        part(pre+'Eight stud journal cover',(x,s*822,R))
        cyl(c+d*814,d,131,14,'dark',2,96)
        turn(c,d,[(817,0),(817,125),(818,128),(821,130),(832,130),(835,128),(836,124),(836,94),(837,92),(840,90),(844,88),(846,84),(846,0)],'paint',128)
        turn(c,d,[(836,95),(836,98),(837,98),(838,97),(838,96)],'fast',128)
        for i in range(8):
            a=i*pi/4;p1=c+V((cos(a)*113,836*s,sin(a)*113))
            bolt(p1,d,8.25,'paint','frame')
        done()

# Equalizers, outboard drop links and double spring plank
for s,side in [(1,'Left'),(-1,'Right')]:
    d=Y*s;pre=side+' • '
    part(pre+'Riveted equalizer',(0,861*s,198))
    poly=[(-550,113),(550,113),(584,144),(584,216),(516,276),(-516,276),(-584,216),(-584,144)]
    plate(poly,s*858,83,'paint',8)
    box((0,s*852,113),(1106,109,18),'paint',4)
    box((0,s*850,278),(1012,114,19),'paint',4)
    for a in range(6):rivet(((a-2.5)*124,s*899,177),d,16.8)
    for t in [-1,1]:
        bolt((t*546,s*899,158),d,23,'paint','fast')
        for z in [134,258]:rivet((t*456,s*899,z),d,5.5,'fast')
        box((t*413,s*837,102),(112,99,33),'frame',9)
        for dx in [-35,35]:bolt((t*413+dx,s*837,85.5),-Z,11)
        box((t*355,s*846,301),(55,52,38),'frame',7)
        cyl((t*355,846*s,313),d,26,60,'frame',4)
        bolt((t*355,876*s,313),d,16,'paint')
    done()
    for t,end in [(-1,'Trailing'),(1,'Leading')]:
        x=t*468
        part(pre+end+' drop link',(x,908*s,428))
        for yy in (875,957):
            plate([(x-48,228),(x-48,287),(x-35,314),(x+35,314),(x+48,287),(x+48,228),(x+34,207),(x+18,200),(x-18,200),(x-34,207)],yy*s,23,'frame',7)
            cyl((x,yy*s,239),Y,46,25,'paint',4)
        cyl((x,918*s,239),Y,29,121,'hub',3)
        cyl((x,975*s,239),Y,31,10,'fast',2)
        bolt((x,980*s,239),d,21,'paint','paint')
        yy=917*s
        turn((x,yy,0),Z,[(238,0),(238,30),(291,30),(302,34),(308,35),(346,34),(354,30),(500,30),(514,34),(524,51),(528,56),(575,56),(584,52),(584,0)],'paint')
        cyl((x,yy,332),Z,49,30,'paint',3,6)
        cyl((x,yy,523),Z,49,10,'fast',2)
        cyl((x,yy,562),X,33,194,'frame',4)
        for j in (-1,1):
            box((x+j*73,yy,587),(26,83,110),'frame',10)
            bolt((x+j*97,yy,562),X*j,23)
        box((x,s*795,632),(192,364,26),'frame',6)
        for j in (-1,1):bolt((x+j*68,yy,645),Z,12)
        done()
        x=t*266;y=793*s
        part(pre+end+' coil nest',(x,y,450))
        for e,z in [(-1,344),(1,548)]:
            cyl((x,y,z),Z,91,14,'frame',3)
            cyl((x,y,z-8*e),Z,62,28,'iron',4)
            cyl((x,y,z-8*e),Z,83,6,'hub',1.5)
        spring((x,y,362),(x,y,530),62,16,4.85)
        spring((x,y,362),(x,y,530),33,9,6.4,'iron')
        cyl((x,y,327),Z,26,36,'fast',1.8,6)
        done()
    part(pre+'Spring plank and lever',(0,s*735,332))
    box((0,730*s,329),(741,284,25),'frame',6)
    box((0,766*s,562),(810,260,27),'frame',6)
    for t in (-1,1):
        plate([(t*x,z) for x,z in [(10,332),(190,332),(186,351),(157,359),(126,382),(108,433),(95,462),(60,473),(10,457)]],s*757,159,'frame',9)
        plate([(t*x,z) for x,z in [(52,341),(174,341),(128,364),(98,423),(56,425)]],s*834,33,'frame',6)
        cyl((t*82,s*830,437),Y,31,84,'hub',3)
        bolt((t*82,s*872,437),d,16)
    box((0,s*848,422),(114,100,146),'paint',13)
    box((0,s*862,422),(96,87,138),'frame',8)
    cyl((0,s*898,388),Y,32,30,'hub',4)
    bolt((0,s*913,388),d,23,'paint','fast')
    bolt((0,s*905,463),d,23,'paint')
    cyl((0,s*856,345),Z,35,56,'fast',2,6)
    cyl((0,s*856,318),Z,24,23,'iron',2)
    box((0,s*785,518),(334,238,54),'frame',10)
    for t in [-1,1]:
        cyl((t*139,s*883,520),Y,28,54,'frame',4)
        bolt((t*139,s*910,520),d,16)
        bolt((t*134,s*844,491),-Z,13)
    done()
    # Tapering semi-elliptical spring leaves, clipped through forged eyes
    part(pre+'Laminated spring',(0,655*s,241))
    for j in range(8):
        l=423-40*j
        line=[(x,258-12*j+46*(x/423)**2) for x in np.linspace(-l,l,31)]
        plate(line+[(x,z-10.8) for x,z in reversed(line)],s*660,96,'spring' if j%2 else 'iron',1.4)
    for t in [-1,1]:
        x=t*425
        cyl((x,660*s,305),Y,35,107,'iron',5)
        cyl((x,660*s,305),Y,21,249,'fast',3)
        box((x,737*s,296),(69,111,49),'frame',8)
        box((x,769*s,252),(65,107,78),'frame',6)
        for y in [604,716]:box((t*201,y*s,237),(34,14,103),'frame',3)
        cyl((t*201,s*660,198),Y,8,147,'fast',1)
        bolt((t*201,s*733.5,198),d,10)
        box((t*201,s*660,274),(34,125,14),'frame',3)
    box((0,655*s,152),(164,199,25),'frame',4)
    box((0,659*s,288),(152,145,64),'iron',7)
    for x in (-63,63):
        for y in [596,722]:
            cyl((x,s*y,242),Z,10,207,'fast')
            bolt((x,s*y,139.5),-Z,14)
    done()
    # Inboard sideframe, with open trusses, cast edge stiffeners, and bearing jaws
    part(pre+'Cast sideframe',(0,s*556,445))
    y=s*550
    box((0,y,493),(1218,106,137),'iron',15)
    box((0,y,556),(1160,152,25),'frame',7)
    box((0,y,431),(1092,138,24),'frame',7)
    for t in (-1,1):
        def rib(poly,yy,w,m,r):plate([(t*x,z) for x,z in poly],s*yy,w,m,r)
        rib([(407,422),(433,507),(492,559),(528,566),(1011,566),(1113,537),(1113,468),(970,449),(900,445),(735,445),(655,390),(504,292),(392,286),(375,314),(393,351),(500,352),(573,416)],550,113,'frame',11)
        rib([(477,548),(496,576),(1008,576),(1115,544),(1115,520),(990,548)],550,144,'frame',5)
        rib([(384,290),(504,285),(729,434),(727,458),(497,311),(384,316)],548,135,'frame',5)
        for j in [-1,1]:
            x=t*A+j*124
            box((x,y,368),(47,143,234),'frame',8)
            box((x,y,258),(61,156,34),'hub',6)
            bolt((x,s*628,258),d,14)
        box((t*A,y,220),(307,127,38),'frame',6)
        for j in [-1,1]:
            bolt((t*A+j*123,y,201),-Z,18)
            rib([(825+j*101,454),(825+j*125,455),(825+j*125,551),(825+j*101,551)],550,143,'frame',5)
        for x in [565,685,965,1054]:
            bolt((x*t,s*606.5,504),d,16)
        box((t*465,s*627,594),(142,215,64),'iron',8)
        box((t*465,s*653,557),(160,143,38),'frame',7)
    done()
    for t,end in [(-1,'Trailing'),(1,'Leading')]:
        x=t*A
        part(pre+end+' journal box',(x,y,R))
        box((x,y,329),(205,146,196),'iron',17)
        cyl((x,y,R),Y,102,169,'hub',7,80)
        cyl((x,s*467,R),Y,85,19,'frame',4,72)
        cyl((x,s*453,R),Y,68,19,'hub',4,72)
        for j in range(6):
            a=tau*j/6;bolt((x+cos(a)*90,s*465,R+sin(a)*90),-d,9)
        # inspection cover and grease fitting
        box((t*A,y,579),(191,119,17),'hub',6)
        box((t*A,y,588),(177,107,9),'frame',4)
        for xx in [-68,68]:
            for yy in [-32,32]:bolt((t*A+xx,y+yy,592.5),Z,10)
        cyl((t*A,y,599),Z,26,15,'hub',3,8)
        cyl((t*A,y,609),Z,14,13,'oil',2,6)
        rivet((t*A,y,615),Z,10,'oil')
        box((x,y,435),(182,149,27),'seal',4)
        box((x,y,451),(214,154,16),'fast',3)
        done()

part('Bolster • transverse casting',(0,0,548))
for s in [-1,1]:
    box((0,s*480,556),(323,622,139),'frame',22)
    box((0,s*469,620),(354,624,24),'frame',7)
    box((0,s*411,491),(371,460,24),'iron',6)
turn((0,0,0),Z,[(482,61),(482,181),(489,195),(506,196),(523,184),(590,184),(590,61)],'iron',128)


for s in [-1,1]:
    box((0,809*s,576),(301,201,121),'frame',14)
    box((0,831*s,632),(328,174,24),'frame',6)
    for x in [-120,120]:bolt((x,865*s,644),Z,14)
    for y in [305,454,595]:
        box((0,y*s,551),(356,27,138),'frame',5)
    for x in [-126,126]:
        for y in [370,526]:bolt((x,s*y,632),Z,15)
done()
part('Centre plate • kingpin socket',(0,0,639))
turn((0,0,0),Z,[(582,61),(582,219),(629,219),(635,215),(635,186),(639,179),(648,179),(651,176),(651,65),(647,61)],'hub',128)
turn((0,0,0),Z,[(649,65),(649,177),(655,177),(657,175),(657,67)],'spring',128)
turn((0,0,0),Z,[(572,45),(572,60),(658,60),(662,55),(662,48),(659,45)],'oil',80)
cyl((0,0,487),Z,65,12,'seam')
for j in range(12):
    a=tau*j/12;bolt((cos(a)*198,sin(a)*198,635),Z,12)
done()
for t,end in [(1,'Forward'),(-1,'Aft')]:
    part(end+' • motor cradle',(t*450,0,470))
    box((465*t,0,489),(123,1076,112),'iron',10)
    box((465*t,0,548),(160,1041,18),'frame',4)
    for yy in [-375,317]:
        box((t*465,yy*t,558),(139,64,10),'hub',3)
        for xx in [413,517]:bolt((t*xx,t*yy,563),Z,10)
    for y in [-435,435]:
        for x in [416,514]:bolt((x*t,y,557),Z,14)
    done()
    part(end+' • power junction',(t*111,t*355,402))
    box((t*111,t*355,425),(134,159,127),'iron',10)
    box((t*111,t*355,484),(158,178,20),'frame',4)
    for j in [-1,1]:
        cyl((124*t,(355+22*j)*t,355),Z,19,27,'oil',2,6)
        cyl((124*t,(355+22*j)*t,340),Z,15,11,'seal',2)
    box((t*181,t*355,425),(13,138,102),'hub',4)
    for y in [302,408]:
        for z in [392,459]:bolt((t*187,t*y,z),X*t,9)
    done()
    # Opposed drives, split gearcases and torque stays
    part(end+' • traction motor',(t*509,-80*t,307))
    def drive(y):return (509*t,y*t,307)
    cyl(drive(-78),Y,138,553,'iron',12,88)
    for yy in [-333,170]:
        cyl(drive(yy),Y,149,28,'frame',4,80)
        for i in range(12):
            a=tau*i/12
            bolt((509*t+128*cos(a),(yy+(-14 if yy<0 else 14))*t,307+128*sin(a)),Y*(-t if yy<0 else t),10)
    for q in [-1,1]:
        for k in range(6):box((509*t+q*72,(-102+k*25)*t,442),(34,13,36),'frame',3)
    cyl(drive(-364),Y,112,44,'hub',8)
    cyl(drive(-390),Y,66,19,'frame',3)
    cyl(drive(231),Y,73,106,'hub',4)
    for j in range(16):
        a=tau*j/16
        rod((t*509+138*cos(a),-319*t,307+138*sin(a)),(t*509+138*cos(a),155*t,307+138*sin(a)),6,'iron',1,12)
    box((331*t,-211*t,367),(134,168,94),'frame',9)
    box((331*t,-211*t,414),(140,176,14),'hub',4)
    for x in [281,381]:
        for y in [-278,-144]:bolt((x*t,y*t,421),Z,8)
    for i in [0,1]:
        a=V((315+i*44,-127,372));b=V((286+i*52,62,425));c=V((203+i*54,213,236));d1=V((124,333+i*44,365))
        def bez(h):return a*(1-h)**3+b*(3*h*(1-h)**2)+c*(3*h*h*(1-h))+d1*h**3
        pipe([(u*t,v*t,w) for u,v,w in [bez(j/32) for j in range(33)]],12,'seal')
        cyl(((315+i*44)*t,-121*t,372),Y,19,25,'oil',2,6)
    done()
    part(end+' • split reduction case',(t*712,t*324,R))
    for y,w,m in [(323,130,'iron'),(323,23,'frame')]:
        r=158 if w==130 else 171
        poly=[(t*(825+cos(j*pi/40)*r),R+sin(j*pi/40)*r) for j in range(-20,21)]
        poly+=[(t*(509+cos(j*pi/36)*(r-53)),307+sin(j*pi/36)*(r-53)) for j in range(18,55)]
        plate(poly,y*t,w,m,6 if w==130 else 3)
    for x,z,r in [(825,R,125),(509,307,75)]:
        cyl((t*x,t*389,z),Y,r,26,'frame',5,80)
        cyl((t*x,t*410,z),Y,r*.65,18,'hub',3,72)
        for j in range(10):
            a=j*tau/10
            bolt((t*x+cos(a)*r*.84,t*402,z+sin(a)*r*.84),Y*t,9)
    box((t*822,t*324,165),(105,149,24),'frame',4)
    bolt((t*822,t*324,153),-Z,16,'oil')
    done()
    part(end+' • brake transom',(1110*t,0,505))
    box((1104*t,0,513),(88,1273,82),'iron',9)
    for z in [470,556]:box((1104*t,0,z),(119,1292,13),'frame',3)
    for s in [-1,1]:
        box((1104*t,s*500,564),(108,205,12),'frame',3)
        for j in [432,527]:
            for xx in (1073,1135):bolt((xx*t,s*j,570),Z,11)
        # Outside wheel tread, on a cantilevered bracket
        box((1174*t,702*s,530),(110,339,58),'frame',8)
        box((1158*t,696*s,558),(135,348,15),'frame',3)
        for y in [578,658,815]:bolt((1146*t,y*s,565.5),Z,13)
        for j in (-1,1):
            box((1178*t,s*(760+j*52),499),(66,24,94),'frame',8)
            cyl((1178*t,s*(760+j*52),463),Y,31,25,'frame',4)
        cyl((1178*t,760*s,463),Y,20,155,'fast',3)
        bolt((1178*t,837.5*s,463),s*Y,16)
    done()
    part(end+' • brake beam',(1223*t,0,305))
    cyl((1223*t,0,305),Y,26,1653,'iron',3)
    for y in [-590,-356,356,590]:
        cyl((1223*t,y,305),Y,38,41,'frame',4)
    for s in [-1,1]:
        beam((1223*t,580*s,305),(1223*t,179*s,243),23,24,'frame',3,X)
    box((1223*t,0,246),(39,380,29),'hub',4)
    for y in [-150,150]:box((1223*t,y,274),(31,23,65),'iron',3)
    done()
    for s,side in [(-1,'R'),(1,'L')]:
        part(end+' '+side+' • brake shoe and hanger',(t*1162,760*s,319))
        arc(t*A,760*s,R,t,323,345,69,.404,'block',1.75)
        arc(t*A,760*s,R,t,345,364,80,.424,'iron',2.4)
        plate([(t*x,z) for x,z in [(1150,178),(1179,182),(1211,251),(1249,282),(1249,329),(1214,359),(1179,445),(1149,451),(1170,364),(1174,282)]],760*s,42,'frame',5)
        for j in [-1,1]:
            y=s*(760+36*j)
            beam((1178*t,y,463),(1223*t,y,305),19,38,'hub',4)
            for x,z in [(1162,463),(1223,305)]:cyl((x*t,y,z),Y,29,19,'hub',3)
        cyl((1223*t,760*s,305),Y,35,102,'frame',4)
        bolt((1223*t,826.5*s,305),Y*s,19)
        for a in [-.31,.31]:
            bolt((t*(A+354*cos(a)),800*s,R+354*sin(a)),Y*s,9)
        done()
    part(end+' • air brake and bellcrank',(1100*t,0,319))
    cyl((1093*t,0,327),X,95,142,'frame',12,80)
    for x in [1046,1137]:
        cyl((x*t,0,327),X,103,14,'hub',3,72)
        for j in range(8):
            a=tau*j/8;bolt(((x+7)*t,89*cos(a),327+89*sin(a)),X*t,8)
    cyl((1169*t,0,327),X,44,30,'fast',4)
    cyl((1201*t,0,327),X,16,48,'rod')
    for y in [-58,58]:
        box((1095*t,y,439),(68,29,97),'iron',5)
        beam((1180*t,y,462),(1223*t,y,246),16,29,'frame',3)
        cyl((1180*t,y,462),Y,26,23,'frame',3)
        box((1151*t,y,465),(89,26,48),'frame',5)
        bolt((1180*t,y+copysign(11.5,y),462),Y*copysign(1,y),12)
    for y in [-416,416]:
        beam((1104*t,y,481),(1143*t,y,383),29,39,'frame',3)
        spring((1144*t,y,387),(1217*t,y,311),13,3.1,12)
        cyl((1223*t,y,305),Y,33,24,'hub',2)
    # air line and unions
    cyl((1082*t,102*t,327),Y,23,31,'oil',2,6)
    path=[(1082,104,327),(1082,167,327),(1082,189,331),(1082,201,346),(1082,206,372),(1082,206,428),(1075,206,443),(1058,206,451),(1022,206,455),(793,206,468),(615,206,468),(567,206,470),(535,206,473),(521,206,482)]
    pipe([(x*t,y*t,z) for x,y,z in path],8,'spring')
    for x in [1078,1048]:
        box((x*t,206*t,462),(20,27,30),'frame',3)
    done()


# Output is the collection alone. Temporary studio is only created after saving.
bpy.context.view_layer.update()
for area in bpy.context.screen.areas:
    if area.type=='VIEW_3D':
        space=area.spaces.active
        space.region_3d.view_distance=3.6
        space.region_3d.view_location=(0,0,.32)
        space.region_3d.view_rotation=V((-2.3,4.9,-1.8)).to_track_quat('-Z','Y')
        space.clip_start=.005;space.overlay.show_overlays=False
        space.shading.color_type='MATERIAL';space.shading.show_cavity=True;space.shading.cavity_type='BOTH'
        space.shading.studio_light='paint.sl'
sc.world=bpy.data.worlds.new('Diffuse sky');sc.world.use_nodes=True
world=sc.world.node_tree.nodes.get('Background')
world.inputs[0].default_value=(.35,.38,.435,1)
world.inputs[1].default_value=.55
bpy.ops.file.pack_all()
print('STATS',len(parts),sum(len(o.data.polygons) for o in parts))
bpy.ops.wm.save_as_mainfile(filepath=str(OUT/'wheel_unit.blend'),compress=True)
bpy.ops.export_scene.gltf(filepath=str(OUT/'wheel_unit.glb'),export_format='GLB',export_extras=True,export_yup=True,export_materials='EXPORT')
