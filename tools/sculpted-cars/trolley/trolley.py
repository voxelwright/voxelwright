"""Bolt-on trolley equipment. Open the clean coach in Blender 4.2 and run this file."""
import bpy,bmesh,os,sys,math,json
import numpy as np
from pathlib import Path
from mathutils import Vector as V
from mathutils.geometry import tessellate_polygon, delaunay_2d_cdt
from mathutils.bvhtree import BVHTree
from math import sin,cos,pi,sqrt,radians,atan2
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
D = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
D.mkdir(parents=True, exist_ok=True)
S=bpy.context.scene
assert set(bpy.data.collections.keys())=={'Wheels','Interior','Exterior'}
assert len(S.objects)==995 and all(i.packed_file for i in bpy.data.images)
bpy.context.preferences.filepaths.save_version=0
C=bpy.data.collections.new('Mod_trolley')
S.collection.children.link(C)
bpy.context.view_layer.update()
X,Y,Z=V((1,0,0)),V((0,1,0)),V((0,0,1))
def color(h):
    def lin(x):return x/12.92 if x<=.04045 else ((x+.055)/1.055)**2.4
    return tuple(lin(n/255.) for n in bytes.fromhex(h))+(1.,)
def finish(name,hex,metal,rough,coat=0.,em=None):
    a=bpy.data.materials.new('Trolley • '+name)
    a.use_nodes=True
    p=a.node_tree.nodes.get('Principled BSDF')
    a.diffuse_color=color(hex)
    p.inputs['Base Color'].default_value=a.diffuse_color
    p.inputs['Roughness'].default_value=a.roughness=rough
    p.inputs['Metallic'].default_value=a.metallic=metal
    p.inputs['Coat Weight'].default_value=coat
    p.inputs['Coat Roughness'].default_value=.18
    if em:
        p.inputs['Emission Color'].default_value=color(em[0])
        p.inputs['Emission Strength'].default_value=em[1]
    return a
white=finish('Pearl casing','e6e8ee',.135,.28,.30)
seal=finish('EPDM isolators','151517',.018,.526)
iron=finish('Oxide steel','46454a',.79,.34)
stainless=finish('Satin stainless','afb1b4',.79,.293,.1)
cast=finish('Zinc castings','96989e',.73,.359,.12)
nickel=finish('Polished nickel','d8d9dc',.91,.208,.25)
spring=finish('Tempered spring steel','b6aca1',.92,.248,.11)
rubber=finish('Black silicone sheds','141416',.046,.39,.08)
deep=finish('Recesses','060608',.06,.595)
shaft=finish('Graphite wound glass','29292c',.38,.305,.185)
sleeve=finish('Heat shrink','1d1b1f',.12,.379)
carbon=finish('Collector carbon','19191b',.19,.535)
drum=finish('Powder coated reels','39393c',.38,.365,.067)
cord=finish('Braided haul line','77736d',.28,.502)
red=finish('Scarlet safety vinyl','ca0914',.03,.32,.16)
ivory=finish('Reflective white','fbfbfd',.09,.28,.12)
black=finish('Black screen print','08080a',.017,.401)
yellow=finish('Voltage amber','ffa700',.04,.28,.12)
board=finish('Smoked matrix','121213',.039,.356,.015)
off=finish('Dormant lens','242322',.07,.409)
led=finish('Amber diode','ff9000',.07,.245,.09,('ff7100',.97))
core=finish('Amber emitter','ffc238',.04,.24,.08,('ff9a00',2.4))
def seq(a,b,n):return [a+(b-a)*i/n for i in range(n+1)]
def bez(a,b,c,d,n=16):
    return [V(a)*(1-t)**3+3*V(b)*t*(1-t)**2+3*V(c)*t*t*(1-t)+V(d)*t**3 for t in seq(0,1,n)]
def surface(key,axis,u,v,origin):
    o=S.objects[key];m=o.matrix_world
    bvh=BVHTree.FromPolygons([m@a.co for a in o.data.vertices],[p.vertices[:] for p in o.data.polygons])
    def proj(x,y,d=0.):
        p,_,_,_=bvh.ray_cast(axis*origin+u*x+v*y,-axis)
        assert p is not None,(key,x,y)
        return p+axis*d
    return proj
roof=surface('Roof • crown | Compound roof shell',Z,X,Y,4)
tail=surface('Rear • coachwork | Engine door',-X,-Y,Z,7)
def group(name,sharp=36):
    global title,verts,faces,indices,mats,angle
    title=name;verts=[];faces=[];indices=[];mats=[];angle=sharp
def push(m,vs,fs):
    k=len(verts)
    verts.extend(map(tuple,vs))
    if m not in mats:mats.append(m)
    i=mats.index(m)
    for f in fs:
        faces.append(tuple(k+j for j in f));indices.append(i)
def done(closed=True):
    me=bpy.data.meshes.new(title)
    me.from_pydata(verts,[],faces)
    for m in mats:me.materials.append(m)
    me.polygons.foreach_set('material_index',np.array(indices,dtype=np.int32))
    if closed:
        bm=bmesh.new();bm.from_mesh(me)
        bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
        assert all(e.is_manifold for e in bm.edges),title
        bm.to_mesh(me);bm.free()
    me.update()
    assert not me.validate(verbose=True),title
    me.shade_smooth();me.set_sharp_from_angle(angle=radians(angle))
    for f in me.polygons:
        if len(f.vertices)>4:f.use_smooth=False
    o=bpy.data.objects.new(title,me)
    C.objects.link(o)
    return o
def loft(m,rows,caps=True,loop=False):
    n=len(rows[0]);l=len(rows);k=n*(l-1)
    fs=[]
    for j in range(l if loop else l-1):
        a=j*n;b=((j+1)%l)*n
        fs.extend((a+i,a+(i+1)%n,b+(i+1)%n,b+i) for i in range(n))
    if caps and not loop:fs.extend([tuple(reversed(range(n))),tuple(range(k,k+n))])
    push(m,[p for row in rows for p in row],fs)
def basis(ax):
    w=V(ax).normalized()
    a=(Y if abs(w.y)<.95 else Z).cross(w).normalized()
    return a,w.cross(a),w
def circle(p,a,b,r,n,phase=0):
    return [p+r*(a*cos(t)+b*sin(t)) for t in seq(phase,phase+2*pi,n)[:-1]]
def lathe(m,p,ax,profile,n=40,loop=False,phase=0):
    a,b,w=basis(ax);p=V(p)
    loft(m,[circle(p+z*w,a,b,r,n,phase) for z,r in profile],loop=loop)
def rod(m,p,q,r,b=0.,n=32,r2=None):
    p=V(p);q=V(q);l=(q-p).length
    if r2 is None:r2=r
    t=min(b,.46*l,r*.4,r2*.4)
    if t>0:
        profile=[(t*(1-cos(a)),r-t+t*sin(a)) for a in seq(0,pi/2,3)]
        profile.extend((l-t*(1-sin(a)),r2-t+t*cos(a)) for a in seq(0,pi/2,3))
    else:profile=[(0,r),(l,r2)]
    lathe(m,p,q-p,profile,n)
def disc(m,p,axis,t1,t2,r,b=0.,n=40,r2=None):
    rod(m,p+t1*axis,p+t2*axis,r,b,n,r2)
def pipe(m,line,r,n=12,loop=False):
    line=list(map(V,line));rows=[]
    for i,p in enumerate(line):
        w=((line[(i+1)%len(line)] if loop or i<len(line)-1 else p)-(line[i-1] if loop or i else p)).normalized()
        if not i:a,b,_=basis(w)
        else:
            b=w.cross(a).normalized()
            a=b.cross(w)
        rows.append(circle(p,a,b,r,n))
    loft(m,rows,loop=loop)
def rect(w,h,r,k=9,mx=1,my=1):
    poly=[]
    for i,(s,t) in enumerate([(1,1),(-1,1),(-1,-1),(1,-1)]):
        u=s*(w/2-r);v=t*(h/2-r)
        poly.extend((u+r*cos(a),v+r*sin(a)) for a in seq(i*pi/2,(i+1)*pi/2,k))
        if i%2==0:poly.extend((a,v+t*r) for a in seq(u,-u,mx)[1:-1])
        else:poly.extend((u+s*r,a) for a in seq(v,-v,my)[1:-1])
    return poly
def block(m,F,u,v,w,h,r,d0,d1,b=.0,k=6):
    b=min(b,r*.95,(d1-d0)*.47)
    prof=([(0,d0),(0,d1)] if not b else
       [(b*(1-sin(a)),d0+b*(1-cos(a))) for a in seq(0,pi/2,3)]+[(b*(1-cos(a)),d1-b*(1-sin(a))) for a in seq(0,pi/2,3)])
    loft(m,[[F(x+u,y+v,d) for x,y in rect(w-2*t,h-2*t,r-t,k)] for t,d in prof])
def xy(x,y,z):return V((x,y,z))
def bolt(p,w,r=.013,bright=stainless):
    disc(iron,p,w,-.001*r/.013,.13*r,r*1.32,r*.038,24)
    disc(bright,p,w,.115*r,.255*r,1.25*r,.051*r,24)
    disc(bright,p,w,.235*r,1.14*r,r,.102*r,6)
    disc(iron,p,w,1.135*r,1.154*r,.43*r,.009*r,6)
    disc(deep,p,w,1.15*r,1.158*r,.335*r,0,6)
def film(m,F,outline,d,step=.02):
    # Tessellate in UV on the real panel so curved decals retain their contact.
    ps=list(map(V,outline));n=len(ps)
    if step:
        xx,yy=zip(*ps)
        grid=[V((x,y)) for x in np.arange(min(xx)+step*.62,max(xx),step) for y in np.arange(min(yy)+step*.48,max(yy),step)]
        pts,edges,fs,_,_,_=delaunay_2d_cdt(ps+grid,[],[list(range(n))],1,1e-7)
    else:
        pts=ps;fs=tessellate_polygon([ps])
    if not fs:raise ValueError(title)
    vs=[F(x,y,d) for x,y in pts]
    a,b,c=[vs[i] for i in fs[0]]
    x,y=pts[fs[0][0]]
    if (b-a).cross(c-a).dot(F(x,y,d+.002)-a)<0:fs=[f[::-1] for f in fs]
    used=sorted(set(i for f in fs for i in f));remap={a:i for i,a in enumerate(used)}
    push(m,[vs[i] for i in used],[[remap[i] for i in f] for f in fs])
def seal_edge(m,F,poly,back,front):
    rows=[[F(x,y,d) for x,y in poly] for d in (back,front)]
    u,v=poly[0];p=F(u,v,back)
    if (F(u+.005,v,back)-p).cross(F(u,v+.005,back)-p).dot(F(u,v,front)-p)<0:rows=rows[::-1]
    loft(m,rows,False)
def warning(F,u,bottom,size,rear=False):
    # Printed border, high-contrast keyline and lightning flash with arrow tip.
    h=size*.914
    def frame(inset):
        a=[V((u-size*.5+inset,bottom+inset*.59)),V((u+size*.5-inset,bottom+inset*.59)),V((u,bottom+h-inset*1.238))]
        p=[]
        for j,q in enumerate(a):
            x=q+(a[j-1]-q)*.058;y=q+(a[(j+1)%3]-q)*.058
            p.extend(bez(x,q,q,y,5))
            p.extend(y.lerp(a[(j+1)%3].lerp(q,.058),f) for f in seq(0,1,24)[1:-1])
        return p
    ink=red if rear else black
    boltpath=[(.513,.717),(.455,.717),(.36,.376),(.523,.445),(.489,.275),(.443,.298),(.50,.151),(.596,.314),(.546,.276),(.622,.55),(.461,.478)]
    outlines=[frame(0),frame(.024*size),frame(.093*size),[V((u+size*(x-.5),bottom+h*y)) for x,y in boltpath]]
    # Cut a single printed skin at every change in the slope of the casting.
    # Include the pigment contours as constrained edges in the same triangulation.
    breaks=[row[0].z for row in sections if bottom<row[0].z<bottom+h] if not rear else seq(bottom,bottom+h,28)[1:-1]
    pts=[];edges=[];loops=[]
    for outline in outlines:
        start=len(pts)
        pts.extend(outline)
        loops.append(list(range(start,len(pts))))
    for z in breaks:
        edges.append((len(pts),len(pts)+1))
        pts.extend([V((u-size,z)),V((u+size,z))])
    for x in seq(u-.5*size,u+.5*size,24)[1:-1]:
        edges.append((len(pts),len(pts)+1))
        pts.extend([V((x,bottom-.01)),V((x,bottom+h+.01))])
    ps,es,fs,_,_,owners=delaunay_2d_cdt(pts,edges,loops,1,0.000001,True)
    used=sorted({i for face,ids in zip(fs,owners) if 0 in ids for i in face})
    remap={j:i+len(verts) for i,j in enumerate(used)}
    verts.extend(tuple(F(*ps[i],.00092)) for i in used)
    border={}
    for f,ids in zip(fs,owners):
        if 0 not in ids:continue
        mat=[ivory,ink,ivory if rear else yellow,ink][max(ids)]
        if mat not in mats:mats.append(mat)
        faces.append(tuple(remap[j] for j in f))
        indices.append(mats.index(mat))
        for a,b in zip(f,f[1:]+f[:1]):
            if (b,a) in border:del border[(b,a)]
            else:border[a,b]=True
    edge_indices={}
    for a,b in border:
        for i in (a,b):
            if i not in edge_indices:
                edge_indices[i]=len(verts)
                verts.append(tuple(F(*ps[i],-.00006)))
        faces.append((remap[b],remap[a],edge_indices[a],edge_indices[b]))
        indices.append(mats.index(ivory))
# Traction inverter. Gasket follows the full transverse crown.
px=-4.134
group('Inverter | Conformal roof seal')
foot=rect(1.635,1.128,.164,12,24,28)
loft(seal,[[roof(px+x,y,-.00004) for x,y in foot],
           [xy(px+x,y,2.993) for x,y in foot],
           [xy(px+x*.996,y*.996,2.998) for x,y in foot]])
done()
group('Inverter | Rolled flange and joint')
block(white,xy,px,0,1.684,1.189,.188,2.995,3.026,.007,14)
block(iron,xy,px,0,1.667,1.176,.179,3.025,3.029,.0013,14)
done()
group('Inverter | Composite fairing')
sections=[]
for a in seq(0,pi/2,36):
    z=3.028+.218*sin(a)
    w=1.658-.043*sin(a)-.395*(1-cos(a))
    h=1.165-.012*sin(a)-.27*(1-cos(max(0,a-.44)*1.389))
    r=.18-.068*sin(a)
    sections.append([xy(px+x,y,z) for x,y in rect(w,h,r,16,20,10)])
loft(white,sections)
shell=done()
group('Inverter | Access lid and captive screws')
pipe(cast,[xy(px+x,y,3.24605) for x,y in rect(1.063,.718,.088,14)],.0013,8,True)
pipe(white,[xy(px+x,y,3.24611) for x,y in rect(1.055,.710,.084,14)],.00138,8,True)
for x in (-.493,0,.493):
    for y in (-.325,.325):bolt(xy(px+x,y,3.246),Z,.0054)
for s in (-1,1):
    for x in (-.627,-.321,0,.321,.627):bolt(xy(px+x,s*.594,3.0105),Y*s,.0064)
done()
for s,label in ((1,'Left'),(-1,'Right')):
    F=lambda x,z,d:xy(x,s*(.5825-.006*(z-3.028)/.218+d),z)
    group('Inverter | '+label+' split cooling bank')
    x0=px+.165;z0=3.101
    block(cast,F,x0,z0,.856,.145,.012,-.004,.002,.0018)
    block(deep,F,x0,z0,.836,.131,.006,.001,.003,.0008)
    for z in (3.034,3.168):
        block(white,F,x0,z,.847,.007,.003,.0005,.008,.0018)
    for x in (-.42,0,.42):
        block(white,F,x0+x,z0,.0105,.134,.003,.002,.0085,.0014)
    for i in range(1,5):
        z=3.035+i*.02635
        # Actual inclined cooling vanes with exposed silver bottom returns.
        face=[(z+.004,.0022),(z+.0055,.0036),(z+.0015,.010),(z-.0032,.010),(z-.004,.0092),(z-.003,.0065)]
        for j in (-1,1):
            xc=x0+j*.21
            loft(white,[[F(xc+dx,v,f) for v,f in face] for dx in (-.2055,.2055)])
    for j in (-1,1):
        for i in range(1,25):
            x=x0+j*i*.01674
            rod(iron,F(x,3.038,.0031),F(x,3.165,.0031),.00086,0,6)
    done()
    FE=surface(shell.name,Y*s,X,Z,1.)
    group('Inverter | '+label+' voltage placard')
    warning(lambda x,z,d:FE(-s*x,z,d),-s*(px-.455),3.035,.202)
    done(False)
# Load-spreading saddle. Six isolating pucks take up the camber.
bx=-2.867
spacing=.345
group('Saddle | Six roof compression mounts')
for x in (-.276,.276):
    for y in (-.54,0,.54):
        p=xy(bx+x,y,0)
        rim=circle(p,X,Y,.052,48)
        loft(seal,[[roof(q.x,q.y,-.00006) for q in rim],[q+Z*2.997 for q in rim]])
        disc(stainless,p,Z,2.996,3.012,.051,.0035,48)
        disc(iron,p,Z,3.011,3.017,.046,.0008)
done()
group('Saddle | Stainless bridge plate')
block(cast,xy,bx,0,.703,1.237,.076,3.016,3.079,.007,13)
block(stainless,xy,bx,0,.683,1.217,.07,3.078,3.085,.0028,13)
for x in (-.276,.276):
    for y in (-.54,0,.54):
        p=xy(bx+x,y,3.085)
        disc(iron,p,Z,-.001,.005,.041,.001)
        disc(stainless,p,Z,.004,.014,.037,.002)
        bolt(p+.0135*Z,Z,.024)
for s in (-1,1):
    for x in (-.24,0,.24):
        bolt(xy(bx+x,.618*s,3.048),s*Y,.010)
done()
# A pair of insulated through-feed glands couples the plinth to the inverter.
group('Saddle | Protected double feed')
for s in (-1,1):
    p=xy(bx-.351,s*.329,3.05)
    disc(iron,p,-X,-.002,.113,.019,.002)
    for d in (0,.066):
        disc(cast,p,-X,d-.001,d+.016,.026,.0018,6)
        disc(seal,p,-X,d+.015,d+.023,.021,.001)
    for i in range(7):
        disc(sleeve,p,-X,.023+i*.006,.027+i*.006,.021,.001)
done()
inclination=radians(29.25)
A=V((-cos(inclination),0,sin(inclination)))
L=4.80
for s,side in ((1,'Port'),(-1,'Starboard')):
    p=xy(bx,s*spacing,0)
    group(side+' | Bearing plinth')
    block(iron,xy,p.x,p.y,.39,.348,.06,3.084,3.096,.004)
    loft(cast,[[p+xy(x,y,z) for x,y in rect(w,h,r,9)] for w,h,r,z in [
      (.38,.338,.056,3.095),(.38,.338,.056,3.104),(.378,.336,.055,3.107),
      (.322,.283,.051,3.161),(.317,.278,.049,3.163),(.313,.274,.047,3.164)]])
    for a in (-1,1):
        for b in (-1,1):bolt(p+xy(.125*a,.102*b,3.164),Z,.0135)
    disc(stainless,p,Z,3.163,3.176,.116,.0032,64)
    disc(iron,p,Z,3.175,3.188,.099,.002,64)
    done()
    group(side+' | Five shed high voltage bushing')
    # Molded skirts with a rounded drip edge and an undercut on the underside.
    prof=[(3.187,.086),(3.19,.089),(3.207,.089),(3.211,.084)]
    for i in range(5):
        z=3.215+.045*i
        prof.extend((z+t,r) for t,r in [(.000,.082),(.002,.083),(.004,.086),(.006,.102),
            (.004,.111),(.001,.115),(.001,.119),(.003,.121),(.008,.122),(.012,.121),
            (.016,.117),(.022,.098),(.024,.087),(.026,.084),(.030,.082)])
    prof.extend([(3.432,.082),(3.435,.079)])
    lathe(rubber,p,Z,prof,64)
    disc(iron,p,Z,3.434,3.444,.081,.002,56)
    done()
    group(side+' | Preloaded steel coil and races')
    disc(iron,p,Z,3.443,3.540,.054,.002)
    disc(nickel,p,Z,3.443,3.455,.082,.0028,56)
    disc(nickel,p,Z,3.531,3.545,.082,.0028,56)
    coil=[p+xy(.069*cos(t),.069*sin(t),3.461+.063*t/(pi*6.6)) for t in seq(0,pi*6.6,210)]
    pipe(spring,coil,.0086,14)
    disc(cast,p,Z,3.544,3.572,.069,.002)
    disc(iron,p,Z,3.568,3.578,.058,.002)
    done()
    pivot=p+Z*3.615
    group(side+' | Swivel clevis and trunnions')
    disc(stainless,p,Z,3.577,3.615,.061,.006)
    disc(iron,pivot,Y,-.043,.043,.066,.0065,56)
    for t in (-1,1):
        axis=t*Y
        disc(cast,pivot,axis,.038,.066,.075,.008,56)
        disc(nickel,pivot,axis,.064,.070,.055,.0028,48)
        disc(iron,pivot,axis,.069,.072,.038,.0008)
        disc(stainless,pivot,axis,.071,.082,.035,.0044)
        bolt(pivot+axis*.081,axis,.017,nickel)
    done()
    group(side+' | Telescopic spring socket')
    def span(m,a,b,r,edge=.001,n=40,r2=None):disc(m,pivot,A,a,b,r,edge,n,r2)
    span(cast,.036,.143,.045,.004,40,.058)
    span(nickel,.101,.128,.057,.0028)
    span(iron,.139,.161,.061,.002)
    span(stainless,.155,.411,.067,.0045,56,.062)
    span(nickel,.165,.179,.068,.0018)
    span(nickel,.392,.413,.063,.002)
    span(iron,.411,.418,.058)
    span(cast,.417,.545,.056,.002,40,.051)
    span(nickel,.536,.554,.055,.0018)
    span(iron,.552,.561,.052)
    span(stainless,.558,.638,.053,.002,40,.049)
    span(nickel,.629,.645,.052,.0028)
    span(sleeve,.643,.819,.042,.0015,40,.036)
    for u in (.268,.507,.593):
        for t in (-1,1):
            bolt(pivot+A*u+Y*t*({.268:.064,.507:.051,.593:.050}[u]),t*Y,.0078)
    for u in (.743,.785,.808):
        span(iron,u,u+.015,.044,.0023)
    done()
    group(side+' | Graphite pole')
    span(shaft,.819,L+.004,.034,.0015,40,.0248)
    for a in (.84,.86,L-.054):
        span(sleeve,a,a+.009,.035 if a<1 else .026,.0015)
    pole=done()
    pole['angle_deg']=math.degrees(inclination)
    pole['swivel_to_harp_m']=L
    tip=pivot+A*L
    group(side+' | Harp ferrule and hinge pin')
    span(iron,L-.025,L+.003,.027)
    span(stainless,L,L+.113,.0315,.0027,40,.036)
    span(nickel,L+.078,L+.097,.037,.002)
    span(iron,L+.112,L+.121,.034)
    span(cast,L+.116,L+.159,.036,.002)
    heel=tip+A*.159
    disc(stainless,heel,Y,-.038,.038,.04,.005)
    for t in (-1,1):bolt(heel+Y*t*.037,t*Y,.014)
    done()
    group(side+' | Bowed collector harp')
    shoe=heel+xy(-.340,0,.176)
    def bow(x,z):return heel+xy(-x,0,z)
    # Open teardrop casting and the articulated yoke that holds the runner level.
    lower=bez(bow(.009,-.008),bow(.067,-.044),bow(.16,-.056),bow(.214,-.031),18)
    lower+=bez(lower[-1],bow(.31,.008),bow(.335,.088),shoe,24)[1:]
    pipe(stainless,lower,.0163,20)
    pipe(nickel,bez(bow(.008,.005),bow(.11,.067),bow(.245,.101),bow(.335,.165),24),.0125,16)
    for t in (-1,1):
        q=bow(.06,.034)
        disc(iron,q,t*Y,.009,.014,.009,.0012)
        bolt(q+t*Y*.013,t*Y,.006)
    disc(cast,shoe,Y,-.028,.028,.025,.0035)
    for t in (-1,1):bolt(shoe+Y*.027*t,Y*t,.009)
    disc(iron,shoe,Z,.016,.036,.028,.002)
    disc(nickel,shoe,Z,.031,.042,.039,.002)
    done()
    group(side+' | Carbon contact shoe')
    def runner(x,y,d):return shoe+xy(x,y,d)
    block(iron,runner,0,0,.268,.072,.031,.041,.056,.004,10)
    block(carbon,runner,0,0,.308,.083,.037,.054,.081,.006,12)
    for t in (-1,1):
        block(carbon,runner,0,t*.024,.3,.033,.016,.079,.087,.0035,9)
    block(deep,runner,0,0,.295,.014,.006,.0805,.0817,.0004)
    done()
    # Conformal rear door attachment and captive spool. The outer guide leads
    # the rope tangent to the front of the drum, clear of the radiator trim.
    hub=xy(-5.995,s*.423,1.117)
    group(side+' | Retriever mounting flange')
    def rubberback(y,z):
        a=tail(-y,z)
        return a+X*.00006
    # A low, wide bond pad sits entirely below the raised crimson band.
    ring=circle(hub-Z*.032,-Y,Z*.63,.130,72)
    loft(seal,[[rubberback(v.y,v.z) for v in ring],[V((hub.x,v.y,v.z)) for v in ring]])
    disc(iron,hub,-X,-.0006,.018,.147,.003,72)
    disc(cast,hub,-X,.017,.024,.152,.002,72)
    done()
    group(side+' | Spring return drum')
    lathe(drum,hub,-X,[(.023,.161),(.025,.173),(.028,.178),(.032,.18),(.068,.18),(.071,.179),
                       (.073,.176),(.074,.167),(.076,.161)],80)
    disc(iron,hub,-X,.075,.081,.173,.0016,80)
    lathe(drum,hub,-X,[(.080,.176),(.082,.180),(.084,.181),(.090,.181),(.094,.180),(.097,.177),
                       (.098,.168),(.099,.11),(.101,.056),(.103,.046)],80)
    for a in seq(0,2*pi,6)[:-1]:
        bolt(hub+xy(-.098,.151*sin(a),-.151*cos(a)),-X,.0042,iron)
    done()
    group(side+' | Spool spindle and cord guide')
    disc(seal,hub,-X,.100,.111,.052,.002)
    disc(stainless,hub,-X,.110,.126,.046,.0035,48)
    disc(nickel,hub,-X,.125,.14,.037,.003,48)
    disc(cast,hub,-X,.139,.154,.029,.0024,6)
    disc(iron,hub,-X,.153,.156,.015,.001)
    disc(deep,hub,-X,.155,.1565,.010,.0004,6)
    guide=hub-X*.117+Z*.177
    rod(stainless,guide+X*.030,guide-X*.008,.015,.0016)
    rod(iron,guide-Z*.014,guide+Z*.020,.012,.002)
    rod(nickel,guide+Z*.019,guide+Z*.028,.010,.001)
    rod(cord,hub-X*.117+Z*.043,guide,.0051,0,14)
    done()
    group(side+' | Taut retriever line and swaged ends')
    attach=bow(.214,-.031)
    start=guide+Z*.025
    direction=(attach-start).normalized()
    # One straight run from the guide to the eye below the harp.
    rod(cord,start,attach-direction*.068,.0051,0,16)
    for origin,w in ((start,direction),(attach,-direction)):
        disc(stainless,origin,w,.058,.083,.0088,.0014,24)
        disc(iron,origin,w,.070,.073,.0092,.00045,24)
    disc(nickel,attach,-direction,.012,.062,.008,.0015,20)
    disc(stainless,attach,Y,-.018,.018,.019,.0022,28)
    for t in (-1,1):bolt(attach+Y*t*.0175,Y*t,.0065)
    done()
    print(side,'pivot',pivot,'contact',shoe+.087*Z,'haul',start,attach,'length',(attach-start).length,flush=True)
group('Rear | High voltage door decal')
warning(tail,0,1.000,.215,True)
done(False)
# Fitted change-of-fleet vinyl. The new printed face follows the host sheet
# at the depth of the existing raised number plus the film thickness.
def path(nodes):
    out=[V(nodes[0])]
    for p in nodes[1:]:
        if len(p)==2:
            a=out[-1]
            out.extend(a.lerp(V(p),t) for t in seq(0,1,max(1,math.ceil((a-V(p)).length/4)))[1:])
        else:
            out.extend(bez(out[-1],p[:2],p[2:4],p[4:],11)[1:])
    return out
digits=[
  path([(3.4,54),(31.2,54),(31.2,45.1),(11.2,45.1),(10.1,34.8),(12.8,36.6,15.2,37.4,18.1,37.4),
   (27.2,37.4,33,30.1,33,19.1),(33,7.1,26.2,0,16.1,0),(6.9,0,.5,5.2,0,15.1),(9.4,15.1),
   (10,10.8,12.3,8.3,16.3,8.3),(21.2,8.3,23.5,12.3,23.5,18.7),(23.5,25.4,21,29,16.3,29),
   (13,29,10.9,27.6,9.5,25.5),(.9,26.4)]),
  path([(36.3,54),(69.1,54),(69.1,46.2),(58.8,31.4,55.7,17.2,54.2,1),(43.4,1),
    (44.8,17.6,50.1,33.6,59,44.9),(36.3,44.9)]),
  path([(74,36.2),(84.2,44.1),(84.2,1),(94.1,1),(94.1,54),(86.3,54),(74,45.3)]),
  path([(100,37.9),(100.6,48.9,106.4,55,116.1,55),(126.1,55,132.3,49.4,132.3,39.9),
        (132.3,31.9,128.4,26.7,119.6,19.1),(114.8,15,112.2,12.1,111.7,9.6),(132.9,9.6),(132.9,1),
        (99,1),(99.2,10.7,103.1,17.1,111.5,24.6),(120.3,32.4,122.5,35.7,122.5,40.1),
        (122.5,44.2,120.2,46.6,116.2,46.6),(112,46.6,109.7,43.5,109.3,37.9)])]
def fleet(name,key,ax,u,v,org,x,z,w,h,d):
    F=surface(key,ax,u,v,org)
    group('Fleet 5712 | '+name)
    poly=[(x+a,z+b) for a,b in rect(w+.025,h+.021,.008,6,38,18)]
    seal_edge(white,F,poly,-.00003,d+.00112)
    film(white,F,poly,d+.00112,.009)
    for path_ in digits:
        film(black,F,[(x+(a/132.9-.5)*w,z+(b/55-.5)*h) for a,b in path_],d+.00158,.007)
    done(False)
fleet('Nose','Nose • coachwork | Moulded front mask',X,Y,Z,7,-.90465,1.262,.352,.144,.00260)
fleet('Tail','Rear • coachwork | Upper cowl',-X,-Y,Z,7,.6958,2.704,.418,.168,.00280)
for s,side in ((-1,'Right'),(1,'Left')):
    fleet(side,side+' • cant rail | Header panels',Y*s,-X*s,Z,2,-s*4.925,2.735,.401,.151,.00144)
# 15-row, condensed route matrix with separate inactive and powered pixels.
glyph={
'1':['...##....','..###....','.####....','##.##....','...##....','...##....','...##....','...##....','...##....','...##....','...##....','...##....','...##....','########.','########.'],
'C':['..#####..','.#######.','###...###','##.....##','##.......','##.......','##.......','##.......','##.......','##.......','##.......','##.....##','###...###','.#######.','..#####..'],
'A':['...###...','...###...','..##.##..','..##.##..','..##.##..','.##...##.','.##...##.','.##...##.','#########','#########','##.....##','##.....##','##.....##','##.....##','##.....##'],
'L':['##.......']*13+['#########']*2,
'I':['########']*2+['...##...']*11+['########']*2,
'F':['#########']*2+['##.......']*4+['########.']*2+['##.......']*7,
'O':['..#####..','.#######.','###...###']+['##.....##']*9+['###...###','.#######.','..#####..'],
'R':['#######..','########.','##....###','##.....##','##.....##','##.....##','##....###','########.','#######..','##..###..','##...##..','##...###.','##....##.','##....###','##.....##'],
'N':['##.....##','###....##','###....##','####...##','####...##','##.##..##','##.##..##','##.###.##','##..##.##','##..##.##','##...####','##...####','##....###','##....###','##.....##']}
lit=set()
col=0
for ch in '1 CALIFORNIA':
    if ch==' ':col+=7;continue
    for row,line in enumerate(glyph[ch]):
        for i,c in enumerate(line):
            if c=='#':lit.add((col+i,7-row))
    col+=len(glyph[ch][0])+2
nc=col-2
def route(name,key,ax,u,v,org,xc,zc,w,h,sx,sy):
    F=surface(key,ax,u,v,org)
    group('1 CALIFORNIA | '+name+' matrix')
    poly=[(xc+x,zc+y) for x,y in rect(w,h,.012,6,96,20)]
    seal_edge(board,F,poly,-.00005,.00102)
    film(board,F,poly,.00102,.012)
    done(False)
    group('1 CALIFORNIA | '+name+' LEDs')
    def pixel(m,x,y,r,d,n):
        p=[F(x+r*sx*cos(a),y+r*sy*sin(a),d) for a in seq(0,2*pi,n)[:-1]]
        push(m,p,[tuple(range(n))])
    for i in range(-4,nc+4):
        for j in range(-8,9):
            x=xc+sx*(i-(nc-1)/2);y=zc+sy*j
            if (i,j) in lit:
                pixel(led,x,y,.474,.00142,12)
                pixel(core,x,y,.329,.00178,10)
            else:pixel(off,x,y,.213,.00126,8)
    done(False)
route('Front','Front • destination header | Destination glazing',X,Y,Z,7,0,2.705,1.676,.237,.0121,.0126)
route('Curbside','Right • window bay 05 | Route lens',-Y,X,Z,2,3.4585,2.4235,1.702,.173,.0118,.00976)
bpy.context.view_layer.update()
print(len(C.objects),'trolley parts',sum(len(o.data.loop_triangles) for o in C.objects),'triangles')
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

def deliver():
    # Studio lights and proofs are handled in a separate session, after saving.
    assert not bpy.data.libraries and all(im.packed_file for im in bpy.data.images)
    assert all(o.type=='MESH' and len(o.users_collection)==1 for o in S.objects)
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type!='VIEW_3D':continue
            r=area.spaces.active.region_3d
            r.view_rotation=V((-15.3,24,-6.27)).to_track_quat('-Z','Y')
            r.view_location=(-.10,0,2.75)
            r.view_distance=14.6
    prefs=bpy.context.preferences.addons['cycles'].preferences
    prefs.compute_device_type='OPTIX';prefs.refresh_devices()
    for dev in prefs.devices:dev.use=dev.type=='OPTIX'
    assert any(dev.use and dev.type=='OPTIX' for dev in prefs.devices)
    assert S.render.engine=='CYCLES' and S.cycles.device=='GPU'
    assert bpy.ops.wm.save_as_mainfile(filepath=str(D/'car-trolley.blend'),compress=True)=={'FINISHED'}
    temp=D/'complete.glb'
    assert bpy.ops.export_scene.gltf(filepath=str(temp),check_existing=False,export_format='GLB',use_active_scene=True,export_yup=True,export_hierarchy_full_collections=True,export_materials='EXPORT',export_texcoords=True,export_normals=True,export_cameras=False,export_lights=False,export_animations=False,export_morph=False,export_skins=False,export_extras=False)=={'FINISHED'}
    portable_glb(temp)
    temp.replace(D/'car-trolley.glb')
deliver()
