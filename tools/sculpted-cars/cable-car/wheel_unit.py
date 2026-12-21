"""Single cable railway truck. Shop dimensions in mm, scene in metres."""
import bpy,bmesh,os,sys,math,random
from math import pi,sin,cos,sqrt,tau,atan2
from mathutils import Vector,Matrix
import numpy as np
from pathlib import Path
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
root = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
root.mkdir(parents=True, exist_ok=True)
work=root/'wheel_study'
work.mkdir(exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=bpy.context.scene
scene.unit_settings.system='METRIC'
wheel=bpy.data.collections.new('Wheel')
scene.collection.children.link(wheel)
wheel['track_gauge_mm']=1067
wheel['wheel_diameter_mm']=559
wheel['axle_spacing_mm']=1270
wheel['description']='Single four-wheel truck. Rail heads z=0. Flanges inside gauge. X forward, Y left.'
rng=np.random.default_rng(271)
N=1024
def noise(nx,ny=None):
    ny=ny or nx
    a=rng.normal(size=(ny,nx)).astype('f')
    def stretch(a,n):
        u=np.arange(N)*n/N
        i=u.astype(int)
        t=(u-i).astype('f')
        t=t*t*(3-2*t)
        return a[:,i]*(1-t)+a[:,(i+1)%n]*t
    return stretch(stretch(a,nx).T,ny).T

def png(label,a,data=False):
    im=bpy.data.images.new('Truck | '+label,width=N,height=N,alpha=False)
    if data: im.colorspace_settings.name='Non-Color'
    values=np.ones((N,N,4),dtype='f')
    values[:,:,:3]=np.clip(a,0,1)
    im.pixels.foreach_set(values.ravel())
    im.filepath_raw=str(work/(label+'.png'))
    im.file_format='PNG'
    im.save()
    im.pack()
    return im
textures={}
def texture(label,albedo,height,rough,metal):
    dx=(np.roll(height,1,1)-np.roll(height,-1,1))
    dy=(np.roll(height,1,0)-np.roll(height,-1,0))
    normal=np.stack((dx,dy,np.ones_like(dx)),axis=-1)
    normal/=np.linalg.norm(normal,axis=2,keepdims=True)
    textures[label]=(png(label+' color',albedo/255),png(label+' normal',.5+.5*normal,True),
        png(label+' finish',np.stack([np.ones_like(dx),rough+dx*0,metal+dx*0],-1),True))
cloud=noise(4)*.42+noise(12)*.32+noise(33)*.24+noise(86)*.19+noise(235)*.16
sand=noise(392)*.56+noise(810)*.43+noise(N)*.50
pits=np.clip(noise(335)*.48+noise(155)*.23+sand*.28-1.02,0,1)
rust=np.clip(cloud*.7+noise(102)*.25+sand*.14-.47,0,1)
wear=np.clip(noise(24)*.3+sand*.35+noise(128)*.22-.68,0,1)
def tint(c,f):return np.array(c,dtype='f')*f[...,None]
for label,base,g,oxide,r,m in [
    ('Foundry black',(57,54,52),.067,1,.48,.69),
    ('Graphite casting',(44,43,43),.055,.76,.51,.66),
    ('Forged iron',(75,72,69),.035,.82,.39,.79),
    ('Oil tempered',(85,81,78),.018,.54,.31,.86),
    ('Rubbed edges',(129,118,105),.026,.72,.36,.83),
    ('Blackened strap',(48,45,42),.039,1.1,.44,.75)]:
    a=tint(base,1+.147*cloud+.086*sand-.36*pits)+tint((52,20,4),rust*oxide)+tint((63,58,56),wear)
    texture(label,a,g*(sand+noise(230)*.54-3*pits+cloud*1.1),r+.046*cloud+.04*sand+.15*rust-.18*wear,m-.38*rust-.1*pits)
rings=noise(2,895)*.75+noise(8,362)*.36+noise(3,87)*.34
streaks=noise(9,601)*.65+noise(6,143)*.31
texture('Turned steel',tint((184,174,161),1+.074*rings+.024*sand+.04*cloud)-tint((24,36,43),rust),
        .016*rings+.005*sand,.291+.052*rings+.035*cloud+.018*sand,.92-.21*rust)
texture('Burnished tread',tint((151,146,139),1+.072*streaks+.04*cloud+.022*sand)-tint((24,34,42),rust),
        .01*streaks+.003*sand,.236+.04*streaks+.034*cloud+.016*sand,.93-.2*rust)
grain=noise(5,196)*.48+noise(13,560)*.34+noise(4,47)*.36+noise(3,21)*.21
texture('Oiled hardwood',tint((117,73,42),1+grain*.26+cloud*.11+sand*.055),.06*grain+.025*sand,.58+.055*grain,.018)
def material(label,col,metal,rough):
    m=bpy.data.materials.new('Truck | '+label)
    m.diffuse_color=(*[(v/255)**2.2 for v in col],1)
    m.use_nodes=True
    nt=m.node_tree
    bs=nt.nodes.get('Principled BSDF')
    bs.inputs['Base Color'].default_value=m.diffuse_color
    bs.inputs['Metallic'].default_value=metal
    bs.inputs['Roughness'].default_value=rough
    if label in textures:
        def node(k,x,y):
            n=nt.nodes.new(k);n.location=(x,y);return n
        def link(a,i,b,j):nt.links.new(a.outputs[i],b.inputs[j])
        color,norm,orm=[node('ShaderNodeTexImage',-960,350-i*345) for i in range(3)]
        for n,im in zip((color,norm,orm),textures[label]):n.image=im
        link(color,0,bs,'Base Color')
        nm=node('ShaderNodeNormalMap',-540,0)
        link(norm,0,nm,'Color');link(nm,'Normal',bs,'Normal')
        split=node('ShaderNodeSeparateColor',-540,-340)
        link(orm,0,split,0);link(split,1,bs,'Roughness');link(split,2,bs,'Metallic')
    return m
cast=material('Foundry black',(57,54,52),.7,.47)
dark=material('Graphite casting',(44,43,43),.7,.5)
forged=material('Forged iron',(75,72,69),.8,.4)
spring=material('Oil tempered',(85,81,78),.86,.31)
rub=material('Rubbed edges',(129,118,105),.83,.36)
strap=material('Blackened strap',(48,45,42),.75,.44)
turned=material('Turned steel',(184,174,161),.92,.3)
tread=material('Burnished tread',(151,146,139),.93,.24)
wood=material('Oiled hardwood',(117,73,42),0,.6)
grease=material('Oil seam',(21,17,14),.46,.35)
brass=material('Aged bronze',(147,106,58),.77,.41)
# Geometry helpers. All parts carry their own local pivot.
X=Vector((1,0,0));Y=Vector((0,1,0));Z=Vector((0,0,1))
V=Vector
group='Truck'
def geom(name,v,f,mat,bev=0,sm=False,uv=None,idx=None,segments=3):
    me=bpy.data.meshes.new(name)
    ctr=sum((V(p) for p in v),V())/len(v)
    me.from_pydata([V(p)-ctr for p in v],[],f)
    mats=mat if isinstance(mat,list) else [mat]
    for m in mats:me.materials.append(m)
    if idx is not None:me.polygons.foreach_set('material_index',np.array(idx,dtype=np.int32))
    if uv is not None:
        me.uv_layers.new(name='UVMap').data.foreach_set('uv',np.asarray(uv,dtype='f').ravel())
    bm=bmesh.new()
    bm.from_mesh(me)
    bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
    if bev:
        edges=[e for e in bm.edges if e.calc_face_angle(0)>.42]
        if edges:
            bmesh.ops.bevel(bm,geom=edges,offset=bev,segments=segments,affect='EDGES',profile=.52,clamp_overlap=True)
    for fa in bm.faces:fa.smooth=True
    for e in bm.edges:e.smooth=e.calc_face_angle(0)<(.80 if sm else .74)
    if uv is None:
        layer=bm.loops.layers.uv.new('UVMap')
        for fa in bm.faces:
            ax=max(range(3),key=lambda i:abs(fa.normal[i]))
            u,v=[(1,2),(0,2),(0,1)][ax]
            for l in fa.loops:
                p=l.vert.co+ctr
                l[layer].uv=(p[u]/403,p[v]/403)
    bm.to_mesh(me);bm.free()
    me.transform(Matrix.Scale(.001,4));me.update()
    ob=bpy.data.objects.new(group+' • '+name,me)
    wheel.objects.link(ob)
    ob.location=ctr*.001
    if bev and not sm:
        mod=ob.modifiers.new('Machined flats','WEIGHTED_NORMAL')
        mod.keep_sharp=True;mod.weight=40
    return ob
def prism(name,outline,y,width,m=cast,b=3):
    n=len(outline)
    return geom(name,[(x,y+d,z) for d in (-width*.5,width*.5) for x,z in outline],
        [list(range(n)),list(range(n,2*n))]+[(i,(i+1)%n,(i+1)%n+n,i+n) for i in range(n)],m,b)
def box(name,p,d,m=cast,b=3,rot=None):
    p=V(p);r=rot if rot is not None else Matrix.Identity(3)
    v=[p+r@V((x*d[0]/2,y*d[1]/2,z*d[2]/2)) for z in (-1,1) for x,y in [(-1,-1),(1,-1),(1,1),(-1,1)]]
    return geom(name,v,[[0,1,2,3],[4,5,6,7]]+[[i,(i+1)%4,(i+1)%4+4,i+4] for i in range(4)],m,b)
def basis(axis):
    a=V(axis).normalized();u=Z if abs(a.z)<.9 else X
    v=a.cross(u).normalized();return v.cross(a),v,a
def beam(name,p,q,w,h,m=forged,b=3):
    p,q=V(p),V(q)
    u,v,a=basis(q-p)
    return box(name,(p+q)/2,((p-q).length,w,h),m,b,Matrix((a,-v,u)).transposed())
def lathe(name,c,axis,profile,m,n=64,mid=None):
    # Closed annulus, section (axial offset, radius). UV follows cutting direction.
    u,v,a=basis(axis);c=V(c);k=len(profile)
    verts=[c+a*d+(cos(i*tau/n)*u+sin(i*tau/n)*v)*r for i in range(n) for d,r in profile]
    f=[];uv=[];idx=[]
    dist=0
    for j,(d,r) in enumerate(profile):
        l=(j+1)%k
        D,R=profile[l]
        st=dist;dist+=math.hypot(D-d,R-r)
        for i in range(n):
            h=(i+1)%n
            f.append((i*k+j,h*k+j,h*k+l,i*k+l))
            t=i/n;T=(i+1)/n
            uv.extend(((t,st/210),(T,st/210),(T,dist/210),(t,dist/210)))
            idx.append(mid.get(j,0) if mid else 0)
    return geom(name,verts,f,m,sm=True,uv=uv,idx=idx)
def cyl(name,p,ax,r,h,m=forged,b=1,n=36):
    u,v,a=basis(ax);p=V(p)
    verts=[p+a*d+r*(cos(i*tau/n)*u+sin(i*tau/n)*v) for d in [-h/2,h/2] for i in range(n)]
    return geom(name,verts,[list(range(n)),list(range(n,n*2))]+[(i,(i+1)%n,(i+1)%n+n,i+n) for i in range(n)],m,b,segments=2 if n<=12 else 3)
def rod(name,p,q,r,m=forged,b=1,n=32):
    return cyl(name,(V(p)+V(q))*.5,V(q)-V(p),r,(V(q)-V(p)).length,m,b,n)
def fast(p,ax,r=12,nut=False,m=rub):
    a=V(ax).normalized();p=V(p)
    cyl('washer',p+.12*r*a,a,r*1.24,.26*r,strap,.07*r,24)
    cyl('hex nut' if nut else 'bolt head',p+.59*r*a,a,r,.73*r,m,.09*r,6)
    if nut:cyl('stud end',p+.98*r*a,a,.6*r,.49*r,forged,.08*r,20)
def tube(name,path,r,m=forged,n=14):
    path=list(map(V,path));pts=[];faces=[]
    u=basis(path[1]-path[0])[0]
    for i,p in enumerate(path):
        a=(path[min(i+1,len(path)-1)]-path[max(i-1,0)]).normalized()
        v=a.cross(u).normalized();u=v.cross(a)
        pts.extend([p+r*(cos(k*tau/n)*u+sin(k*tau/n)*v) for k in range(n)])
        if i:
            for k in range(n):
                h=(k+1)%n
                faces.append(((i-1)*n+k,(i-1)*n+h,i*n+h,i*n+k))
    last=len(pts)
    return geom(name,pts,faces+[list(range(n)),list(range(last-n,last))],m,sm=True)
def coil(x,y,z0,z1,r,wire,turns):
    pts=[]
    for t in np.linspace(0,1,round(turns*56)):
        a=tau*turns*t+pi/3
        z=z0+wire+(z1-z0-2*wire)*(t-.045*sin(t*tau)/tau)
        pts.append((x+r*cos(a),y+r*sin(a),z))
    tube('helical compression spring',pts,wire,spring,20)
def curve(p,q,r,s,n=12):
    return [tuple((1-t)**3*a+3*t*(1-t)**2*b+3*t*t*(1-t)*c+t**3*d for a,b,c,d in zip(p,q,r,s)) for t in np.linspace(0,1,n+1)]
H=279.5
A=635
for e,end in [(1,'Leading'),(-1,'Trailing')]:
    x=A*e
    group=end+' wheelset'
    cyl('through axle',(x,0,H),Y,56,1558,forged,4,72)
    for s,side in [(1,'L'),(-1,'R')]:
        group=end+' '+side
        out=s*Y;c=V((x,0,H))
        def hub(name,y,r,h,m,b=2,n=72):return cyl(name,c+out*y,out,r,h,m,b,n)
        # Rail gauge faces at +/-533.5. Rounded inboard flange and a rolled field edge.
        section=[(498,235),(498,286),(499,293),(501,297),(504,300),(508,301.5),(512,301.5),
            (516,300.5),(519,298),(521,294),(524,287),(527,282.5),(530,280.3),(533.5,279.5),
            (549,279.5),(580,279.5),(603,279.5),(609,279.5),(614,278.8),(618,276.5),
            (621,272),(621,268),(620,267),(620,241),(619,238),(616,235)]
        tire=lathe('flanged tyre',c,out,section,[forged,tread,turned,rub],192,
             {**{i:1 for i in range(10,18)},**{i:2 for i in range(18,25)},4:3,5:3,6:3,7:3,8:3,9:3})
        tire['tread_radius_m']=.2795;tire['gauge_face_y_m']=s*.5335
        # Concentric tool tracks around the faced shoulder.
        for radius,w in [(241,.65),(243,.25),(265,.23),(267,.45)]:
            lathe('turning line',c,out,[(619.8,radius-w),(620.27,radius-w*.55),(620.3,radius+w*.53),(619.8,radius+w)],rub,160)
        lathe('cast dished wheel centre',c,out,[(502,220),(505,211),(514,205),(535,200),(544,190),(548,166),(546,129),
            (539,110),(523,93),(511,90),(511,65),(606,65),(608,90),(603,101),(583,115),
            (578,132),(576,175),(579,193),(585,201),(605,207),(612,214),(614,225),(614,232),(611,235),(502,235)],dark,144)
        lathe('tyre retaining lip',c,out,[(612,229),(616,229),(618,231),(618,233),(616,235),(612,235)],spring,160)
        # Flared fillets run from raised hub into the inner rim.
        for k in range(8):
            a=k*tau/8+.04*e
            profile=[(84,38),(107,33),(119,24),(151,19),(183,21),(196,26),(210,41),(220,46)]
            pts=[(x+u*cos(a)-v*sin(a),H+u*sin(a)+v*cos(a)) for u,v in profile+[(u,-v) for u,v in profile[::-1]]]
            prism('wheel gusset',pts,s*585,45,dark,6)
        hub('pressed hub',559,96,134,cast,6)
        hub('machined boss',637,81,36,forged,4)
        hub('journal seal',659,75,12,grease,2)
        hub('thrust collar',484,81,41,spring,3)
        hub('collar ridge',463,75,9,rub,1)
        hub('axle shoulder',430,65,64,strap,5)
        # Deep journal body slides between the two horns.
        box('oil box',(x,s*721,H),(213,124,222),dark,15)
        box('top saddle',(x,s*726,H+117),(241,139,23),strap,6)
        box('bottom keeper',(x,s*729,H-116),(229,138,20),forged,5)
        for dx in (-111,111):
            box('guide cheek',(x+dx,s*733,H),(19,116,211),cast,5)
        box('cover gasket',(x,s*791,H),(224,23,227),grease,8)
        box('lid rim',(x,s*804,H),(224,15,224),rub,6)
        box('journal cover',(x,s*814,H),(219,22,219),cast,7)
        hub('dust ring',827,87,14,strap,3)
        hub('rolled cover bead',836,83,12,rub,3)
        hub('axle cap',844,79,21,forged,6,96)
        hub('cap face',854,72,5,cast,2,96)
        for dz in (-65,65):
            cyl('oil port',(x,s*856,H+dz),out,4,3,grease,.5,18)
            cyl('plug',(x,s*858,H+dz),out,2,2,rub,.4,14)
        for dx in (-82,82):
            for dz in (-82,82):
                p=V((x+dx,s*825,H+dz))
                cyl('lid ferrule',p+out*3,out,16.5,7,rub,1.7)
                cyl('recess',p+out*7,out,13,3,grease,.7)
                cyl('square lid bolt',p+out*11,out,11,10,forged,1.4,8)
            fast((x+dx,s*762,H+128),Z,16)
        fast((x,s*755,H-126),-Z,23,True)
        cyl('grease pot',(x,s*754,H+136),Z,24,25,forged,3)
        cyl('filler cap',(x,s*754,H+151),Z,23,11,rub,1.8,6)
# Main suspension.
for s,side in [(1,'L'),(-1,'R')]:
    group=side+' running gear'
    out=s*Y
    def plate(label,pts,y,d,m=cast,b=3):return prism(label,pts,s*y,d,m,b)
    def button(label,x,y,z,r,d,m=forged,b=2):return cyl(label,(x,s*y,z),out,r,d,m,b)
    def mirrored(pts):return [(-x,z) for x,z in pts[:0:-1]]+pts
    top=mirrored([(0,201),(284,201),(347,202),(430,206),(488,211),(504,216),(511,227),(514,274),(532,285),(539,281)])
    low=mirrored([(0,153),(304,153),(447,156),(510,158),(582,159),(583,178)])
    plate('dropped equaliser',top+low[::-1],735,99,forged,5)
    for e in [-1,1]:
        def wing(name,pts,y,w,m=cast,b=3):return plate(name,[(e*x,z) for x,z in pts],y,w,m,b)
        # Arch over journal with sloping spring seat and horizontal top flange.
        arch=curve((364,429),(458,459),(553,511),(642,502))+curve((642,502),(726,496),(796,441),(844,370))[1:]
        wing('arched pedestal',arch+[(886,375),(913,424),(949,450),(963,535),(956,564),(681,564),(534,548),(370,509)],716,100,cast,6)
        wing('pedestal rim',[(x,z-2) for x,z in arch]+[(x,z+13) for x,z in arch[::-1]],721,112,forged,2.9)
        wing('upper chord',[(357,498),(518,539),(664,555),(964,555),(965,573),(641,573),(515,561),(357,520)],719,128,strap,3)
        wing('horn',[(526,395),(544,471),(634,507),(719,476),(754,392),(734,379),(700,409),(571,409),(551,377)],706,86,dark,6)
        for xx,zz in [(555,445),(708,443),(861,440),(934,501)]:
            fast((e*xx,s*(749 if xx<800 else 766),zz),out,13)
        # Tapering brace along the lower jaw.
        line=curve((316,199),(400,209),(466,346),(521,387))
        wing('curved horn brace',line+[(x+7,z-4) for x,z in line[::-1]],761,24,spring,1.5)
        wing('horn strap',[(505,207),(522,207),(522,388),(506,388)],726,97,strap,3)
    # Graduated steel leaves. Narrow clearance between successive rolled edges.
    for i,span in enumerate([414,402,390,378,364,340,311]):
        arc=[(x,427-i*15+88*(abs(x)/410)**1.56) for x in np.linspace(-span,span,49)]
        plate('leaf %02d'%(i+1),arc+[(x,z-14) for x,z in arc[::-1]],716,97,spring if i%2==0 else forged,2)
    for e in [-1,1]:
        x=e*381
        wing_pts=[(e*j,z) for j,z in [(350,533),(413,533),(412,469),(402,447),(379,427),(353,447)]]
        plate('leaf eye shackle',wing_pts,777,33,cast,5)
        box('shackle head',(x,s*730,531),(72,146,32),strap,4)
        button('shackle bush',x,797,468,17,10,grease)
        button('eye pin',x,806,468,13,15,rub)
        fast((x,s*736,547),Z,13,True)
        for yy in (660,772):
            box('rebound clip',(e*280,s*yy,426),(25,13,105),forged,3,Matrix.Rotation(-e*.25,3,'Y'))
        for j in [-1,1]:
            box('clip bridge',(e*(280-j*13),s*716,426+j*49),(26,119,10),forged,2.5,Matrix.Rotation(-e*.25,3,'Y'))
        for dz in [-31,31]:button('clip rivet',e*(280-dz*.25),781,426+dz,5,6,rub,1)
        # Two outboard springs rise to the ends of the graduated pack.
        x=e*286
        for z,r,h,m in [(204,60,13,cast),(215,53,12,spring),(364,52,12,strap),(373,60,12,cast)]:
            cyl('spring cup',(x,s*717,z),Z,r,h,m,2)
        cyl('spring guide',(x,s*717,291),Z,24,156,strap,2)
        coil(x,s*717,217,365,46,10,5.0)
        box('saddle lug',(x,s*780,186),(48,29,34),cast,4)
        button('saddle rivet',x,795,185,7,6,rub,1)
        fast((x,s*729,153),-Z,17,True)
        fast((x,s*760,210),Z,13)
    box('spring clamp block',(0,s*708,378),(211,152,119),strap,8)
    box('clamp plate rim',(0,s*787,378),(214,16,128),rub,5)
    box('spring clamp face',(0,s*798,378),(211,22,125),cast,4)
    for x in [-75,75]:
        for z in [347,411]:
            button('stud seat',x,811,z,16 if z>380 else 12,7,rub,1.5)
            button('stud crown',x,818,z,12 if z>380 else 9,12,forged,2.5)
        fast((x,s*730,438),Z,15,True)
    button('king stud',0,817,378,18,19,rub,3)
    button('king stud crown',0,828,378,14,9,forged,2)
    for z in [211,309]:cyl('centre spring seat',(0,s*710,z),Z,78,20,cast,3)
    coil(0,s*710,219,301,59,10,3.25)
    cyl('plunger',(0,s*710,260),Z,34,120,spring,3)
    box('fulcrum block',(0,s*729,178),(155,136,76),cast,6)
    box('fulcrum face',(0,s*797,178),(70,26,74),forged,4)
    for x in [-69,69]:
        box('fulcrum cheek',(x,s*761,177),(20,109,89),forged,4)
        fast((x*.65,s*796,179),out,11)
    fast((0,s*728,140),-Z,18,True)
    fast((0,s*766,212),Z,17)
group='Transoms'
# Centre bolster, cast webs and trunnions
def cross(name,outline,x,w,m=cast,b=4):
    ob=prism(name,outline,-x,w,m,b)
    ob.location=Matrix.Rotation(pi/2,3,'Z')@ob.location
    ob.rotation_euler.z=pi/2
    return ob
bol=[(-717,421),(-715,515),(-370,547),(-185,552),(185,552),(370,547),(715,515),(717,421),(550,418),(267,367),(-267,367),(-550,418)]
cross('swing bolster',bol,0,192,dark,8)
cross('upper table',[(-720,511),(-334,544),(334,544),(720,511),(720,535),(338,567),(-338,567),(-720,535)],0,276,forged,4)
cross('bottom flange',[(-698,406),(-554,402),(-269,350),(269,350),(554,402),(698,406),(698,426),(550,423),(265,374),(-265,374),(-550,423),(-698,426)],0,234,cast,4)
for e in [-1,1]:
    for s in [-1,1]:
        for y,z,h in [(174,460,178),(332,467,157),(525,470,116)]:
            box('bolster rib',(e*104,s*y,z),(30,22,h),cast,5)
        beam('diagonal web',(e*104,s*180,380),(e*104,s*318,544),24,24,cast,4)
        for y in [230,307]:
            fast((e*94,s*y,567),Z,15,True)
        box('side bearing foot',(0,s*550,547),(215,153,36),strap,6)
        box('side rubbing plate',(0,s*550,572),(170,118,18),rub,5)
        for x in (-91,91):fast((x,s*550,565),Z,12)
lathe('centre pivot casting',(0,0,0),Z,[(552,55),(552,204),(564,207),(577,205),(580,184),(591,176),(591,54)],cast,120)
lathe('bearing land',(0,0,0),Z,[(586,52),(586,167),(593,167),(596,163),(596,52)],spring,120)
lathe('kingpin bush',(0,0,0),Z,[(552,37),(552,55),(595,55),(596,37)],brass,72)
cyl('socket bottom',(0,0,566),Z,37,5,grease,1)
for i in range(8):
    a=tau*i/8+pi/8
    fast((189*cos(a),189*sin(a),577),Z,11)
for e in [-1,1]:
    group=('Front' if e>0 else 'Rear')+' brake beam'
    x=e*974
    box('end transom',(x,0,483),(104,1420,107),cast,9)
    for z in (431,536):box('channel lip',(x,0,z),(127,1466,19),forged,4)
    for s in [-1,1]:
        out=s*Y
        box('transom corner seat',(e*951,s*688,488),(139,137,143),strap,9)
        for dx in (-39,39):
            for dy in (-27,27):fast((e*(953+dx),s*(690+dy),573 if dx<0 else 559.5),Z,13,True)
        beam('diagonal end brace',(e*977,s*380,489),(e*887,s*686,520),55,43,strap,5)
        for yy in [280,435,670]:
            fast((e*(1020.5 if yy>600 else 1026),s*yy,483),X*e,16,True)
        # Curved tread shoe, iron back, suspension and pull-rod socket
        def arc(r,span):
            return [(e*(A+r*cos(a)),H+r*sin(a)) for a in np.linspace(-span,span,26)]
        prism('tread brake lining',arc(286,.405)+arc(311,.405)[::-1],s*574,76,strap,3)
        prism('brake head',arc(308,.384)+arc(338,.384)[::-1],s*574,93,cast,5)
        for y in [482,640]:
            beam('shoe hanger',(e*989,s*y,439),(e*951,s*y,278),26,48,forged,4)
            cyl('hanger knuckle',(e*982,s*y,422),out,37,36,cast,5)
            fast((e*982,s*(y+17),422),out,17)
        cyl('shoe pin',(e*975,s*572,292),Y,26,221,rub,4)
        cyl('rocker end',(e*959,s*681,292),Y,55,77,dark,7)
        cyl('pull rod barrel',(e*986,s*683,292),X,61,129,cast,9)
        cyl('gland band',(e*1004,s*683,292),X,69,48,forged,4)
        cyl('gland seal',(e*1038,s*683,292),X,52,19,grease,3)
        cyl('adjuster',(e*1059,s*683,292),X,44,30,rub,3,6)
        cyl('adjuster stub',(e*1079,s*683,292),X,26,22,spring,2)
        fast((e*1005,s*749,292),out,13)
        fast((e*1005,s*683,224),-Z,17,True)
        beam('pull bracket',(e*1003,s*683,353),(e*1003,s*683,431),51,49,cast,4)
        box('hanger lug',(e*965,s*420,389),(89,65,95),cast,6)
        beam('crosshead arm',(e*961,s*420,390),(e*981,s*420,287),30,58,forged,6)
        fast((e*962,s*452,392),out,14)
    cyl('shoe cross shaft',(e*981,0,292),Y,37,1110,forged,3)
    for y in [-416,0,416]:
        cyl('shaft boss',(e*981,y,292),Y,48,87,cast,6)
        cyl('boss band',(e*981,y+32,292),Y,51,12,spring,2)
    # Centre lever clears axle under the journal line
    beam('drop lever',(e*981,0,291),(e*848,0,145),41,61,cast,5)
    cyl('clevis pivot',(e*848,0,145),Y,37,109,forged,4)
    for s in [-1,1]:
        fast((e*848,s*54.5,145),Y*s,15,True)
        beam('clevis fork',(e*849,s*34,145),(e*745,s*34,145),16,40,forged,3)
    rod('brake pull',(e*756,0,145),(e*238,0,145),16,spring,2)
    cyl('clevis butt',(e*735,0,145),X,45,37,cast,4)
    cyl('locknut',(e*696,0,145),X,31,30,rub,2,6)
    cyl('sleeve',(e*433,0,145),X,26,146,forged,3,8)
    for xx in (354,514):cyl('jam nut',(e*xx,0,145),X,31,18,rub,2,6)
    # Rockshaft supported on lower transverse channels
    box('lower channel',(e*224,0,198),(61,1380,67),dark,6)
    box('lower channel flange',(e*224,0,166),(80,1374,15),forged,4)
    cyl('brake rocker shaft',(e*224,0,258),Y,21,1278,spring,3)
    for y in [-429,0,429]:
        box('pillow block',(e*224,y,234),(92,76,26),cast,4)
        cyl('rocker pivot',(e*224,y,258),Y,37,77,cast,5)
        for xx in [-39,39]:fast((e*224+xx,y,247),Z,9)
    beam('actuator',(e*224,0,255),(e*248,0,145),45,50,cast,4)
    cyl('lever pin',(e*248,0,145),Y,28,83,rub,2)
    for s in [-1,1]:
        fast((e*248,s*42,145),s*Y,13)
        beam('crank arm',(e*224,s*560,258),(e*128,s*560,225),40,36,forged,4)
        cyl('crank eye',(e*128,s*560,225),Y,27,76,cast,4)
        fast((e*128,s*598,225),s*Y,12,True)
        rod('track brake pushrod',(e*128,s*560,225),(e*128,s*560,97),13,spring,2)
        cyl('brake rod ferrule',(e*128,s*560,125),Z,21,70,forged,3)
        cyl('clevis nut',(e*128,s*560,157),Z,24,17,rub,2,6)
for s,side in [(1,'L'),(-1,'R')]:
    group=side+' track brake'
    out=s*Y
    # Rail head is just outboard of the flange. Raised hardwood block, iron saddle and straps.
    prism('hardwood shoe',[(-310,46),(-283,24),(283,24),(310,46),(310,76),(-310,76)],s*562,85,wood,3)
    box('shoe cap',(0,s*562,83),(628,106,21),cast,4)
    for yy in [517,607]:
        box('retaining strap',(0,s*yy,70),(599,12,27),forged,2)
        for xx in (-263,-128,0,128,263):fast((xx,s*(yy+6),68),out,8)
    for x in [-128,128]:
        box('rod foot',(x,s*562,96),(78,87,22),strap,4)
        for dx in [-27,27]:fast((x+dx,s*576,106),Z,9,True)
    cyl('brake tie',(0,s*678,106),X,21,642,forged,3)
    for e in [-1,1]:
        box('tie lug',(e*283,s*625,101),(41,132,38),cast,5)
        cyl('tie collar',(e*304,s*678,106),X,27,23,spring,3)
        fast((e*321,s*678,106),X*e,15,True)
bpy.context.view_layer.update()
scene.render.engine='CYCLES'
prefs=bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type='OPTIX'
prefs.refresh_devices()
for d in prefs.devices:d.use=d.type=='OPTIX'
assert any(d.use and d.type=='OPTIX' for d in prefs.devices)
print('RENDER DEVICES',[(d.type,d.name) for d in prefs.devices if d.use])
scene.cycles.device='GPU'
scene.cycles.samples=32
scene.cycles.use_denoising=True
scene.cycles.max_bounces=6
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.render.resolution_percentage=100
scene.render.resolution_x=1800;scene.render.resolution_y=1100
scene.world=bpy.data.worlds.new('Neutral reflections')
scene.world.use_nodes=True
bg=scene.world.node_tree.nodes.get('Background')
bg.inputs['Color'].default_value=(.56,.62,.72,1);bg.inputs['Strength'].default_value=.51
bpy.context.preferences.filepaths.save_version=0
for screen in bpy.data.screens:
    for ar in screen.areas:
        if ar.type=='VIEW_3D':
            sp=ar.spaces.active
            sp.clip_start=.005
            sp.region_3d.view_distance=3.25
            sp.region_3d.view_location=(0,0,.29)
            sp.region_3d.view_rotation=V((-2,4,-1.4)).to_track_quat('-Z','Y')
            sp.overlay.show_overlays=False
            sp.shading.color_type='MATERIAL'
            sp.shading.show_cavity=True
            sp.shading.cavity_type='WORLD'
scene.render.filepath='//wheel_study/'
print('OBJECT COUNT',len(wheel.objects),'TRIS',sum(len(p.vertices)-2 for o in wheel.objects for p in o.data.polygons))
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=str(root/'wheel_unit.blend'),compress=True)
bpy.ops.export_scene.gltf(filepath=str(root/'wheel_unit.glb'),export_format='GLB',export_apply=True,export_extras=True,export_yup=True,export_image_format='AUTO')
