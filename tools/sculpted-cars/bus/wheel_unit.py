"""Single 305/70 R22.5 transit wheel. Run in Blender 4.2, in millimetres until mesh creation."""
import bpy, bmesh, math, sys, os
import numpy as np
from math import sin, cos, pi, sqrt, atan2, hypot, exp
from mathutils import Vector
from pathlib import Path
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
D = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
D.mkdir(parents=True, exist_ok=True)
tau=2*pi
bpy.ops.wm.read_factory_settings(use_empty=True)
S=bpy.context.scene
S.unit_settings.system='METRIC'
S.render.engine='CYCLES'
S.cycles.device='GPU'
pref=bpy.context.preferences.addons['cycles'].preferences
pref.compute_device_type='OPTIX'
pref.get_devices()
for d in pref.devices:
    d.use=d.type=='OPTIX'
    if d.use: print('GPU:', d.name)
assert any(d.use for d in pref.devices)
S.cycles.samples=32
S.cycles.use_denoising=True
S.render.resolution_x=S.render.resolution_y=1254
S.render.resolution_percentage=100
S.view_settings.view_transform='AgX'
S.view_settings.look='AgX - Medium High Contrast'
C=bpy.data.collections.new('Wheel')
S.collection.children.link(C)

# Periodic, packed grain normals sized for a 90 mm patch of material.
def grain(name,amount,smooth,seed):
    n=512
    rng=np.random.default_rng(seed)
    f=np.fft.fftfreq(n)
    k=f[:,None]**2+f[None,:]**2
    def noise(s):
        v=np.fft.ifft2(np.fft.fft2(rng.standard_normal((n,n)))*np.exp(-k*s*s*20)).real
        return v/v.std()
    h=noise(smooth)+.48*noise(.55)+.65*noise(smooth*2.8)
    a=np.ones((n,n,4),np.float32)
    for i in range(2):
        a[:,:,i]=amount*(np.roll(h,1,axis=1-i)-np.roll(h,-1,axis=1-i))
    a[:,:,:3]=.5+.5*a[:,:,:3]/np.linalg.norm(a[:,:,:3],axis=2,keepdims=True)
    im=bpy.data.images.new(name,width=n,height=n,alpha=False)
    im.colorspace_settings.name='Non-Color'
    im.pixels.foreach_set(a.ravel())
    im.pack()
    return im
rubbergrain=grain('Vulcanized rubber grain',.125,1.2,913)
castgrain=grain('Cast stipple',.18,1.85,76)
def mat(name,c,m,r,grain=None,strength=1):
    ma=bpy.data.materials.new(name)
    if isinstance(c,(float,int)): c=(c,c,c)
    ma.diffuse_color=(*c,1)
    ma.metallic=m
    ma.roughness=r
    ma.use_nodes=True
    t=ma.node_tree
    p=t.nodes.get('Principled BSDF')
    p.inputs['Base Color'].default_value=(*c,1)
    p.inputs['Roughness'].default_value=r
    p.inputs['Metallic'].default_value=m
    if ma.name in ("Sidewall | carbon black","Road rubber","Mould rib"):
        p.inputs["Specular IOR Level"].default_value=.24
    if grain:
        tex=t.nodes.new('ShaderNodeTexImage')
        tex.location=(-750,-200)
        tex.image=grain
        norm=t.nodes.new('ShaderNodeNormalMap')
        norm.location=(-390,-160)
        norm.inputs['Strength'].default_value=strength
        t.links.new(tex.outputs[0],norm.inputs['Color'])
        t.links.new(norm.outputs[0],p.inputs['Normal'])
    return ma
rubber=mat('Sidewall | carbon black',(.0065,.0062,.0065),0,.61,rubbergrain,1.0)
tread=mat('Road rubber',(.009,.0088,.0086),0,.7,rubbergrain,.86)
groove=mat('Groove floor',.005,0,.83)
rib=mat('Mould rib',.012,0,.49)
silver=mat('Satin silver enamel',(.48,.475,.48),.67,.33,castgrain,.42)
lip=mat('Rolled lip',(.63,.62,.60),.79,.22)
barrel=mat('Well | darkened silver',(.15,.145,.14),.71,.46)
edge=mat('Pierced edges',.48,.72,.255)
black=mat('Cap | textured e-coat',(.006,.006,.0065),.22,.49,castgrain,.78)
seal=mat('Seal',.003,0,.54)
nut=mat('Zinc plated steel',(.575,.54,.485),.88,.205)
stud=mat('Stud | peened end',(.44,.422,.39),.73,.34,castgrain,.38)
iron=mat('Phosphated iron',(.039,.037,.035),.67,.52,castgrain,.8)
steel=mat('Burnished track',(.24,.225,.21),.86,.34)
score=mat('Friction band',(.19,.18,.17),.84,.385)
pad=mat('Pad lining',(.03,.024,.019),.13,.82)
cal=mat('Caliper | graphite casting',(.077,.074,.068),.54,.44,castgrain,.82)
clip=mat('Spring steel',(.26,.24,.21),.85,.32)
def P(r,y,a): return (r*sin(a),y,r*cos(a))
def move(p,q): return tuple(x+y for x,y in zip(p,q))
O=(0,0,0)
class Mesh:
    def __init__(self):
        self.v=[];self.f=[];self.ids=[];self.m=[]
    def add(self,pts):
        i=len(self.v);self.v.extend(pts)
        return list(range(i,len(self.v)))
    def face(self,idx,ma):
        self.f.append(idx)
        if ma not in self.m: self.m.append(ma)
        self.ids.append(self.m.index(ma))
    def link(self,a,b,ma,closed=True):
        for j in range(0 if closed else 1,len(a)):
            self.face([a[j-1],a[j],b[j],b[j-1]],ma)
    def turn(self,pr,ma,n=200,center=O,start=0,closed=True):
        rings=[self.add([move(center,P(r,y,start+tau*i/n)) for i in range(n)]) for r,y in pr]
        for j in range(0 if closed else 1,len(rings)):
            if pr[j-1][0]==pr[j][0]==0: continue
            self.link(rings[j-1],rings[j],ma[j-1] if type(ma)==list else ma)
        return rings
    def finish(self,name,bevel=0,uv=False,smooth=True):
        data=bpy.data.meshes.new(name)
        data.from_pydata([tuple(x*.001 for x in p) for p in self.v],[],self.f)
        for ma in self.m: data.materials.append(ma)
        data.polygons.foreach_set('material_index',self.ids)
        bm=bmesh.new();bm.from_mesh(data)
        bmesh.ops.remove_doubles(bm,verts=bm.verts[:],dist=0.000001)
        bmesh.ops.recalc_face_normals(bm,faces=bm.faces[:])
        if bevel:
            bmesh.ops.bevel(bm,geom=[e for e in bm.edges if e.calc_face_angle(0)>.48],offset=bevel*.001,segments=3,affect='EDGES',clamp_overlap=True,harden_normals=True)
            bmesh.ops.recalc_face_normals(bm,faces=bm.faces[:])
        for f in bm.faces: f.smooth=smooth
        for e in bm.edges: e.smooth=e.calc_face_angle(0)<(.31 if "hex nuts" in name else .54)
        if uv:
            # Seamless periodic texture in the circumferential direction.
            layer=bm.loops.layers.uv.new('Grain')
            for f in bm.faces:
                p=f.calc_center_median()
                r=hypot(p.x,p.z)
                a=atan2(p.x,p.z)
                turns=max(1,round(tau*r/.09))
                for l in f.loops:
                    c=l.vert.co
                    rad=hypot(c.x,c.z)
                    dt=(atan2(c.x,c.z)-a+pi)%tau-pi
                    if r<.06 or name.startswith('Stud'):
                        u,v=c.x/.09,c.z/.09
                    else:
                        u=(a+dt)*turns/tau
                        v=(rad + (c.y if abs(f.normal.y)<.68 else 0))/.09
                    l[layer].uv=(u,v)
        bad=sum(not e.is_manifold for e in bm.edges)
        print(name,len(bm.faces),'nonmanifold',bad,flush=True)
        assert bad==0, name
        bm.to_mesh(data);bm.free();data.update()
        obj=bpy.data.objects.new(name,data);C.objects.link(obj)
        return obj
def spin(name,pr,ma,n=240,uv=False):
    m=Mesh();m.turn(pr,ma,n);return m.finish(name,uv=uv)
def bead(m,r,y,w,h,ma,n=320):
    m.turn([(r+w*cos(tau*j/10),y+h*sin(tau*j/10)) for j in range(10)],ma,n)
# Casing with recessed beds under the tread and a broad, rounded section.
wall=[(285.8,105),(290,111),(298,115),(302,117.8),(305,119),(308,120),
      (312,121.2),(318,122),(323,122.2),(329,123),(341,126),(352,130),
      (367,136),(385,143),(401,148),(414,151),(426,152.4),(432,152.5),
      (439,151.4),(445,150.99),(451,150.5),(456,149.3),(461,148),(467,146),
      (472,144),(478,141),(479,139),(477,136),(475,131),(478,122),
      (480,109),(482,90),(484,68),(485,50),(486,25),(486,0)]
def mir(pr): return pr+[(r,-y) for r,y in pr[-2::-1]]
def width(r):
    for (a,x),(b,y) in zip(wall,wall[1:]):
        if a<=r<=b:return x+(y-x)*(r-a)/(b-a)
    raise ValueError(r)
profile=mir(wall)+[(286,-91),(293,-90),(327,-103),(380,-123),(420,-131),(445,-130),(459,-120),(465,-98),(472,-50),(474,0),(472,50),(465,98),(459,120),(445,130),(420,131),(380,123),(327,103),(293,90),(286,91)]
spin('Tire | 305-70 R22.5 casing',profile,[groove if 27<=j<44 else rubber for j in range(len(profile))],400,True)
m=Mesh()
for s in (1,-1):
    for r,w,h in [(308,1.6,1.2),(317,1.35,1.1),(340,.85,.62),(346,.85,.65),(437.2,1.25,.7),(451.8,1.1,.85),(464.4,1.55,1.1),(468,.52,.5),(476,.6,.58)]:
        bead(m,r,s*width(r),w,h,rib)
m.finish('Tire | mould lines and bead guards')
m=Mesh()
for s in (1,-1):
    for j in range(1200):
        a=tau*j/1200
        ends=[]
        for r in (438.6,450.5):
            ends.append(m.add([P(r,s*(width(r)+h),a+d/r) for d,h in [(-.79,-.45),(-.61,.23),(-.25,.56),(.25,.56),(.61,.23),(.79,-.45)]]))
        m.link(*ends,rib);m.face(ends[0],rib);m.face(ends[1],rib)
m.finish('Tire | ribbed sidewall band')
# Five ribs. Each tread element has drafted walls, a small crown radius
# and a transverse cut which opens into the longitudinal water channels.
m=Mesh()
def block(path,a,span,skew,slit,split=0):
    rows=[]
    for i,(y,r,by,br) in enumerate(path):
        f=i/(len(path)-1)
        g=slit(f)
        center=a+skew(f)/500
        pts=[]
        for sign in (-1,1):
            half=span*.5-g/1000
            if split: half=.00105 if sign==split else half
            for t,ds in [(1,-.42),(.18,-.22),(.055,.02),(.012,.28),(0,.65)]:
                pts.append(P(r+(br-r)*t,y+(by-y)*t,center+sign*(half+(ds if sign==split else -ds)/500)))
        lo,hi=(atan2(pts[j][0],pts[j][2]) for j in (4,9))
        arc=(hi-lo+pi)%tau-pi
        crown=[P(r,y,lo+arc*f) for f in (.25,.5,.75)]
        row=m.add(pts[:5]+crown+pts[5:][::-1])
        if rows:m.link(rows[-1],row,tread)
        rows.append(row)
    m.face(rows[0],tread);m.face(rows[-1],tread)
N=64
for s in (-1,1):
    path=[(s*y,r,s*by,br) for y,r,by,br in [
      (85,494.1,83,478),(85.3,496.4,84,478),(86.5,497.25,85.5,478),(96,496.35,94,478),
      (105,495.3,103,477),(114,493.9,110,476),(121,492.3,116,476),(127,490,121,475),
      (132,487.4,125,474),(136,484.5,130,473),(139.3,481,134,473),(141.3,477.4,136,473)]]
    for i in range(N):
        a=tau*(i+(.26 if s<0 else 0))/N
        for direction in (-1,1):
            block(path,a,tau/N,lambda f:s*(4*f-2*sin(f*pi)),lambda f:3.5+5.1*f,direction)
    path=[(s*y,r,s*by,br) for y,r,by,br in [
        (32.5,497,30,483),(32.8,500.2,31,483),(34,501.1,33,483),(44,500.7,44,482),
        (51,500.3,51,481),(56,500,56,481),(61,499.6,61,481),
        (71,498.7,71,480),(73,497.9,74,480),(73.3,495,75,480)]]
    for i in range(N):
        block(path,(i+.245*s)*tau/N,tau/N,lambda f:s*(6*f+2.2*sin(2*pi*f)),lambda f:1.25+2.7*abs(2*f-1)**5)
path=[(y,r,by,483) for y,r,by in [(-21,498,-23),(-20.8,500.8,-22),(-19.8,501.6,-20),(-12,501.9,-12),(-5,502,-5),(0,502,0),(5,502,5),(12,501.9,12),(19.8,501.6,20),(20.8,500.8,22),(21,498,23)]]
for i in range(N):
    block(path,(i+.5)*tau/N-(4+.615+.65)/500,tau/N,lambda f:4*sin(f*pi),lambda f:1.23+1.7*abs(2*f-1)**6)
m.finish('Tire | siped highway tread',uv=True)
# Rolled flanges and drop centre
pr=[(270,80),(269,87),(269,94),(270,100),(272,106),(275,111),(281,115),
    (286,117.2),(290,118.8),(292,120.1),(295,120.3),(298,119.7),(300.6,118.5),
    (302,116.6),(302.4,114.5),(301.3,112.5),(299,111),(294,110),(290,108),
    (287,105),(285.75,98),(285.75,76),(282,65),(281,52),(281,30),(276,15),
    (269,5),(268,-4),(268,-36),(270,-42),(282,-54),(285.75,-65),
    (285.75,-98),(287,-105),(290,-108),(294,-110),(299,-111),(301.3,-112.5),
    (302.4,-114.5),(302,-116.6),(300.6,-118.5),(298,-119.7),(295,-120.3),(292,-120.1),
    (290,-118.8),(286,-117.2),(281,-115),(275,-111),(272,-106),(270,-100),(269,-94),
    (269,-66),(268,-61),(256,-47),(254,-39),(254,0),(256,9),(266,29),(267,53),(269,60)]
spin('Rim | drop centre and rolled flanges',pr,[lip if j in range(6,18) or j in range(36,46) else silver if j<6 or j==59 or j in range(46,52) else barrel for j in range(len(pr))],320,True)
# Smooth pressed disc. The same 36 degree patch joins its neighbours
# at both radial seams. Offset loops roll around each punched aperture.
def form(r):
    knots=[(188,90,0),(197,88,-.5),(205,81,-1),(212,74.7,-.72),(224,67,-.55),(241,59,-.32),(252,57,-.05),(260,58.2,.38),(266,62,1),(270,68,2)]
    for (x,u,p),(z,v,q) in zip(knots,knots[1:]):
        if r<=z:
            t=max(0,(r-x)/(z-x))
            return u+(v-u)*t*t*(3-2*t)+(z-x)*t*(1-t)*(p*(1-t)-q*t)
    return 68
m=Mesh()
k=24
for j in range(10):
    a=tau*j/10
    bounds=[]
    for h in range(k):bounds.append((188,(-.5+h/k)*tau/10))
    for h in range(k):bounds.append((188+82*h/k,pi/10))
    for h in range(k):bounds.append((270,(.5-h/k)*tau/10))
    for h in range(k):bounds.append((270-82*h/k,-pi/10))
    def ring(t,w,z):
        pts=[]
        for i,(R,A) in enumerate(bounds):
            b=tau*(i/(4*k)-.125)
            x=(25.4+w)*sin(b)
            u=232.1-(20.4+w)*cos(b)
            r=hypot(u,x)*(1-t)+R*t
            v=atan2(x,u)*(1-t)+A*t
            pts.append(P(r,form(r)+z,a+v))
        return m.add(pts)
    loops=[ring(t,3,0) for t in (1,.88,.76,.64,.52,.40,.28,.16,.07,0)]
    loops.extend(ring(0,w,z) for w,z in [(1.65,.13),(.7,-.13),(.16,-.86),(0,-1.8),(0,-10),(.32,-11.4),(1.3,-12)])
    loops.extend(ring(t,3,-12) for t in (0,.07,.16,.28,.40,.52,.64,.76,.88,1))
    for i,(l,r) in enumerate(zip(loops,loops[1:])):
        m.link(l,r,silver if i<9 else edge if i<13 else iron if i<15 else barrel)
m.turn([(188,90),(177,90.3),(153,90.3),(124,90.3),(121.5,90.1),(119.8,89.4),(119,88),(119,79),(120,78),(188,78)],silver,240,start=-pi/10,closed=False)
m.turn([(270,68),(271.7,69),(271.7,54),(270,56)],barrel,240,start=-pi/10,closed=False)
m.finish('Rim | ten pierced windows',uv=True)
# A pressed step, inset seam, and unmarked domed cap.
spin('Hub | dust seal',[(85,80),(115,80),(118,82),(118.7,86),(118.7,90),(117,92),(86,92)],seal)
spin('Hub | blank textured cap',[(0,84),(104,84),(113,89),(115,91),(115.3,94),(114.8,96),(113.4,97.4),
    (109,98.5),(98,99.5),(94,100.5),(91,102),(89.7,104.5),(89,109),(88.7,116),(87.9,125),
    (86.6,130),(84,134.7),(81,137.5),(78,139.1),(74,139.8),(61,140.1),(36,140.6),(0,141)],black,240,True)
m=Mesh()
bead(m,117.6,90,1,1.6,seal)
bead(m,89.5,106,.87,.94,black)
m.finish('Hub | keeper rings')
# Flanged nuts with six flats, conical chamfers and exposed stud ends.
m=Mesh();u=Mesh();l=Mesh()
for i in range(10):
    a=tau*(i+.5)/10
    o=P(154,0,a)
    m.turn([(10,89),(25,89),(26.2,90.6),(26.2,91.4),(25.5,92.5),(10,92.5)],iron,64,o)
    m.turn([(10,92),(25,92),(25.9,92.8),(25.9,94.8),(25,96),(23.5,96.4),(21.5,96.5),(20.5,97.8),(10,97.8)],nut,64,o)
    q=a+.23*sin(17*i)
    loops=[]
    for y,r,fac in [(96.5,19,0),(97.6,19.6,.36),(99.4,19.7,1),(100,19.7,1),(112.5,19.7,1),(113.5,19.7,.95),(115.4,19.4,.37),(116,18.65,0),(116,16.5,0),(115.8,15.9,0),(114.8,15.1,0),(96.5,15.1,0)]:
        vs=[]
        for j in range(96):
            b=tau*j/96
            k=1/cos((b+pi/6)%(pi/3)-pi/6)
            vs.append(move(o,P(r*(1+fac*(min(k,1.144)-1)),y,q+b)))
        loops.append(l.add(vs))
    for j,row in enumerate(loops): l.link(loops[j-1],row,nut)
    u.turn([(0,91),(14.9,91),(14.9,115.2),(13.7,116.2),(13.7,118.3),(12.9,119.3),(11.6,119.6),(0,119.6)],stud,64,o)
    m.turn([(13.7,114),(15.2,114),(15.2,115.3),(14,116.5),(13.7,116.5)],iron,64,o)
m.finish('Fasteners | ten flanged seats')
l.finish('Fasteners | chamfered hex nuts')
u.finish('Studs | ten peened crowns',uv=True)
# Vented iron disc and bell. Inboard side faces -Y.
spin('Brake | rotor bell',[(68,77),(175,77),(175,68),(145,65),(143,34),(137,-25),(138,-32),(142,-40),(149,-42),(149,-80),(145,-82),(140,-83),(137,-85),(134,-91),(103,-91),(100,-94),(98,-97),(75,-97),(72,-96),(68,-95)],iron,200,True)
spin('Hub | axle seat',[(0,-105),(65,-105),(69,-101),(69,85),(0,85)],iron,144,True)
m=Mesh()
for y in (-84,-52):
    pr=[(146,y+1),(150,y),(157,y),(158,y-.25)]
    for r in (161,163,163.65,169,176,178,184,185,190,190.6,197,201,202.2,207,208,211,212):
        pr.append((r,y-.25))
    pr.extend([(213,y),(214,y+1),(214,y+12),(213,y+13),(147,y+13),(146,y+12)])
    if y==-52:pr=[(r,-91-z) for r,z in pr]
    m.turn(pr,[score if 3<=j<=19 and pr[j+1][0]-r<1.6 else steel if 3<=j<=19 else iron for j,(r,z) in enumerate(pr)],240)
m.finish('Brake | ground friction faces')
m=Mesh()
for i in range(48):
    a=i*tau/48
    rings=[]
    for r,w in [(153,4),(161,4),(191,3),(211,2.5)]:
        rings.append(m.add([P(r,y,a+offset/r) for y,offset in [(-72,-w),(-72,w),(-51,w),(-51,-w)]]))
    for a1,b1 in zip(rings,rings[1:]):m.link(a1,b1,iron)
    for t in (rings[0],rings[-1]):m.face(t,iron)
m.finish('Brake | cooling vanes',bevel=.8)
def arch(m,pr,ma,n=28):
    rows=[]
    for i in range(n+1):
        rows.append(m.add([P(r,y,-pi/2+(i/n-.5)*arc) for r,y,arc in pr]))
    for p,q in zip(rows,rows[1:]):m.link(p,q,ma)
    for row in (rows[0],rows[-1]):m.face(row,ma)
m=Mesh()
for y in (-38.75,-96.25):
    arch(m,[(157,y,.77),(209,y,.83),(209,y+12,.83),(157,y+12,.77)],pad)
    z=y+(12 if y>-50 else -5)
    arch(m,[(151,z,.86),(213,z,.89),(213,z+5,.89),(151,z+5,.86)],iron)
m.finish('Brake | pads and backing shoes',bevel=1.35)
m=Mesh()
arch(m,[(152,-21.8,.84),(156,-8,.89),(184,1,.94),(201,3,.9),(225,0,.85),(240,-14,.8),
        (244,-29,.74),(243,-94,.74),(235,-112,.84),(215,-121,.88),(172,-120,.89),
        (154,-111,.9),(154,-101,.9),(219,-101,.88),(219,-21.8,.88)],cal)
m.finish('Brake | carrier',bevel=4,uv=True)
m=Mesh()
for s in (-1,1):
    o=P(184,0,-pi/2+s*.209)
    m.turn([(0,-110),(37,-110),(38,-118),(36,-128),(32,-133),(24,-135),(0,-135)],cal,64,o)
    m.turn([(0,-134),(14,-134),(14,-138),(11,-141),(0,-141)],iron,48,o)
    o=P(231,0,-pi/2+s*.385)
    m.turn([(0,-17),(17,-17),(17,-27),(15,-30),(15,-101),(17,-104),(17,-115),(0,-115)],iron,40,o)
    m.turn([(0,-115),(11,-115),(11,-122),(9,-124),(0,-124)],clip,6,o)
    o=P(210,0,-pi/2+s*.19)
    m.turn([(0,-116),(10,-116),(10,-123),(9,-124),(0,-124)],iron,48,o)
    m.turn([(0,-123),(7.8,-123),(7.8,-129),(7,-130),(0,-130)],clip,6,o)
m.finish('Brake | twin piston housings and guides',uv=True)
m=Mesh()
arch(m,[(239,-46,.6),(246,-46,.62),(246,-70,.62),(239,-70,.6)],clip)
m.finish('Brake | pad spring',bevel=1.5)
# Folded annular lip of the brake splash shield, relieved at the carrier.
guard=mat('Shield | black oxide',.005,.28,.66)
m=Mesh()
rows=[]
for j in range(241):
    a=-pi/2+.5+(tau-1)*j/240
    rows.append(m.add([P(r,y,a) for r,y in [(208,-94),(208,-98),(218,-98),(222,-96),
        (224,-92),(224,-73),(229,-67),(233,-66),(249,-66),(252,-63),(253,-58),(253,-32),
        (251,-31),(250,-33),(250,-58),(248,-62),(232,-62),(228,-63),(221,-71),(221,-91),(218,-94)]]))
for p,q in zip(rows,rows[1:]):m.link(p,q,guard)
m.face(rows[0],guard);m.face(rows[-1],guard)
# The shield lip returns over the caliper bridge.
rows=[]
for j in range(51):
    a=-pi/2-.499+j*.01996
    rows.append(m.add([P(r,y,a) for r,y in [(245,-66),(252,-63),(253,-58),(253,-32),(251,-31),(250,-33),(250,-58),(245,-61)]]))
for p,q in zip(rows,rows[1:]):m.link(p,q,guard)
m.face(rows[0],guard);m.face(rows[-1],guard)
m.finish('Brake | splash shield')
m=Mesh()
for i in range(10):
    o=P(118,0,tau*i/10)
    m.turn([(0,-90),(11,-90),(11,-93),(10,-94),(0,-94)],iron,40,o)
    m.turn([(0,-93),(8,-93),(8,-99),(7,-100),(0,-100)],clip,6,o)
m.finish('Brake | bell fasteners',bevel=.38)
# Store only the asset. The lighting rig below is transient.
S.world=bpy.data.worlds.new('Neutral')
S.world.use_nodes=True
S.world.node_tree.nodes.get('Background').inputs[0].default_value=(.38,.38,.38,1)
S.world.node_tree.nodes.get('Background').inputs[1].default_value=.85
for area in bpy.context.screen.areas:
    if area.type=='VIEW_3D':
        sp=area.spaces.active
        sp.region_3d.view_rotation=Vector((0,-1,0)).to_track_quat('-Z','Y')
        sp.region_3d.view_distance=1.65
        sp.region_3d.view_perspective='ORTHO'
        sp.overlay.show_overlays=False
        sp.shading.color_type='MATERIAL'
bpy.context.preferences.filepaths.save_version=0
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=str(D/'wheel_unit.blend'))
bpy.ops.export_scene.gltf(filepath=str(D/'wheel_unit.glb'),export_format='GLB',export_yup=True,export_cameras=False,export_lights=False,export_image_format='AUTO')
