"""Richter K3 wheel master. Run in Blender 4.2 background mode."""
from pathlib import Path
import bpy,bmesh,math,random,sys
from math import sin,cos,pi,sqrt,hypot,atan2,radians,tau
from mathutils import Vector
from mathutils.geometry import delaunay_2d_cdt
import numpy as np
D=Path(__file__).parent
proof=D/'wheel_work'
proof.mkdir(exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
s=bpy.context.scene
s.unit_settings.system='METRIC'
s.render.engine='CYCLES'
pref=bpy.context.preferences.addons['cycles'].preferences
pref.compute_device_type='OPTIX'
pref.refresh_devices()
for device in pref.devices:
    device.use=device.type=='OPTIX'
assert any(device.use for device in pref.devices)
s.cycles.device='GPU'
s.cycles.samples=24
s.cycles.use_denoising=True
s.cycles.max_bounces=7
s.cycles.sample_clamp_indirect=4
s.render.resolution_x=s.render.resolution_y=1024
s.render.resolution_percentage=100
s.view_settings.view_transform='AgX'
s.view_settings.look='AgX - Medium High Contrast'
wheel=bpy.data.collections.new('Wheel')
s.collection.children.link(wheel)
# Drawing coordinates in the face plane, radius 460, depth positive outboard.
unit=.370/460
def mat(name,c,m=0,r=.4,coat=0,spec=.5):
    a=bpy.data.materials.new('K3 • '+name)
    if type(c)!=tuple: c=(c,c,c)
    a.diffuse_color=(*c,1)
    a.use_nodes=True
    b=a.node_tree.nodes.get('Principled BSDF')
    for key,v in [('Base Color',a.diffuse_color),('Roughness',r),('Metallic',m),('Coat Weight',coat),('Coat Roughness',.2),('Specular IOR Level',spec)]:b.inputs[key].default_value=v
    return a
def texture(a,im):
    nt=a.node_tree
    n=nt.nodes.new('ShaderNodeTexImage')
    n.image=im
    n.location=(-340,340)
    nt.links.new(n.outputs['Color'],nt.nodes.get('Principled BSDF').inputs['Base Color'])
    im.pack()
silver=mat('Diamond cut face',(.58,.595,.62),.77,.335,.23)
edge=mat('Polished chamfer',(.75,.78,.82),.9,.18,.2)
graphite=mat('Graphite enamel',(.082,.092,.11),.62,.257,.38)
inner=mat('Shadow grey barrel',(.031,.033,.04),.64,.405)
steel=mat('Zinc steel',(.33,.318,.295),.85,.35)
iron=mat('Cast iron',(.063,.058,.052),.75,.47)
bolt=mat('Black zinc',(.057,.055,.051),.76,.37)
dark=mat('Recess',.009,.22,.47)
rubber=mat('Sidewall',(.013,.0135,.016),0,.56,0,.24)
tread=mat('Tread',(.016,.0165,.018),0,.61,0,.19)
groove=mat('Grooves',.008,0,.66,0,.17)
band=mat('Satin rubber',(.011,.012,.0135),0,.57,0,.25)
blue=mat('Cobalt brake enamel',(.015,.065,.196),.58,.27,.37)
blue2=mat('Cobalt recess',(.01,.035,.096),.45,.35,.25)
pad=mat('Friction compound',(.04,.032,.026),.23,.66)
def rot(p,a):
    x,z=p
    return (x*cos(a)+z*sin(a),z*cos(a)-x*sin(a))
def polar(r,t):return (r*sin(t),r*cos(t))
def pt(p,d):return (-p[0]*unit,d*unit,p[1]*unit)
def circle(r,n=128,c=(0,0),offset=0):return [(c[0]+r*sin(tau*i/n+offset),c[1]+r*cos(tau*i/n+offset)) for i in range(n)]
def mix(a,b,t):return tuple(x*(1-t)+y*t for x,y in zip(a,b))
def smooth(t):
    t=min(1,max(0,t))
    return t*t*(3-2*t)
class Mesh:
    def __init__(self,name):
        self.name=name
        self.v=[];self.f=[];self.m=[];self.mi=[]
    def loop(self,P,d=None):
        ids=list(range(len(self.v),len(self.v)+len(P)))
        self.v.extend(P if d is None else [pt(p,d(p) if callable(d) else d) for p in P])
        return ids
    def face(self,L,m):
        if m not in self.m:self.m.append(m)
        self.mi.append(self.m.index(m))
        self.f.append(L)
    def join(self,a,b,m,closed=True):
        assert len(a)==len(b)
        for i in range(0 if closed else 1,len(a)):
            self.face([a[i-1],a[i],b[i],b[i-1]],m)
    def patch(self,loops,m):
        cs=[];fs=[];ix=[]
        for L in loops:
            fs.append(list(range(len(cs),len(cs)+len(L))))
            for j in L:
                x,y,z=self.v[j]
                cs.append(Vector((-x/unit,z/unit)))
                ix.append(j)
        for F in fs:
            if sum(cs[i].cross(cs[j]) for i,j in zip(F,F[1:]+F[:1]))<0:F.reverse()
        vs,_,faces,orig,_,ins=delaunay_2d_cdt(cs,[],fs,1,1e-5)
        assert len(vs)==len(cs), (len(vs),len(cs))
        for face,src in zip(faces,ins):
            if src==[0]:self.face([ix[orig[i][0]] for i in face],m)
    def lathe(self,profile,m,N=160,c=(0,0),caps=False,phase=0):
        loops=[self.loop(circle(p[0],N,c,phase),p[1]) for p in profile]
        if caps:
            self.face(loops[0],m);self.face(loops[-1],m)
        for i in range(len(loops)-int(caps)):
            self.join(loops[i],loops[(i+1)%len(loops)],profile[i][2] if len(profile[i])>2 else m)
    def done(self,split=35,bevel=0,uv=None):
        me=bpy.data.meshes.new(self.name)
        me.from_pydata(self.v,[],self.f)
        for m in self.m:me.materials.append(m)
        me.polygons.foreach_set('material_index',np.array(self.mi,dtype=np.int32))
        bm=bmesh.new();bm.from_mesh(me)
        bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
        for f in bm.faces:f.smooth=True
        for e in bm.edges:
            if not e.is_manifold: raise ValueError((self.name,'open edge',e.verts[0].co))
            e.smooth=e.calc_face_angle()<radians(split)
        bm.to_mesh(me);bm.free();me.update()
        if uv:
            layer=me.uv_layers.new()
            for loop in me.loops:
                x,y,z=me.vertices[loop.vertex_index].co/unit
                layer.data[loop.index].uv=uv(-x,z)
        o=bpy.data.objects.new(self.name,me)
        wheel.objects.link(o)
        if bevel:
            b=o.modifiers.new('Foundry radii','BEVEL')
            b.width=unit*bevel;b.segments=4;b.limit_method='ANGLE';b.angle_limit=radians(24)
            b.harden_normals=True
            w=o.modifiers.new('Face weighted','WEIGHTED_NORMAL')
            w.keep_sharp=True
        return o
def arc(P,C,B,n=6):
    a=P[-1]
    for i in range(1,n+1):
        t=i/n
        P.append(mix(mix(a,C,t),mix(C,B,t),t))
def line(P,B,n=6):
    a=P[-1]
    for i in range(1,n+1):P.append(mix(a,B,i/n))
def opening(kind,layer):
    # Matched contours for the lip, pocket shoulder and rear of each web.
    if kind==0:
        P=[(0,92),(10.5,92),(11.5,92)]
        arc(P,(16.5,92),(18.5,97))
        line(P,(76.7,202),15)
        arc(P,(80,208),(79.5,217))
        line(P,(78.8,235),4)
        arc(P,(78.8,242),(81.4,248))
        line(P,(107.4,319),10)
        arc(P,(110,326),(103,328.2))
        r=hypot(*P[-1]);t=atan2(*P[-1])
        P.extend(polar(r,t*(1-i/16)) for i in range(1,17))
        if layer:
            Q=[(0,116),(8,116),(9,116)]
            arc(Q,(12,116),(14.5,121))
            line(Q,(58,208),15)
            arc(Q,(60,213),(62,218))
            line(Q,(68,235),4)
            arc(Q,(70,241),(72,247))
            line(Q,(92.4,300),10)
            arc(Q,(95,307),(87,309))
            r=hypot(*Q[-1]);t=atan2(*Q[-1])
            Q.extend(polar(r,t*(1-i/16)) for i in range(1,17))
            if layer==1: P=[mix(p,q,.7) for p,q in zip(P,Q)]
            else:P=Q
    else:
        P=[]
        if layer<2:
            R=22 if not layer else 20.6
            P=[(R*sin(i*pi/24),72-R*cos(i*pi/24)) for i in range(13)]
            arc(P,(R,80),(R+.8,88))
        else:
            P=[(i,97) for i in range(13)]
            arc(P,(18,97),(19,106))
        line(P,[(44.5,219),(38,218),(37,218)][layer],18)
        arc(P,[(45.7,226),(39,224),(38,224)][layer],[(51,233),(41,232),(40,231)][layer])
        line(P,[(65,250),(46,250),(44,249)][layer],4)
        arc(P,[(70,256),(48,256),(45,254)][layer],[(72,265),(49,264),(46,264)][layer])
        line(P,[(89,323),(61,313),(56,307)][layer],10)
        arc(P,[(91.5,332),(63,321),(58,314)][layer],[(83,334),(55,325),(50,316)][layer])
        r=hypot(*P[-1]);t=atan2(*P[-1])
        P.extend(polar(r,t*(1-i/16)) for i in range(1,17))
    return P+[(-x,z) for x,z in P[-2:0:-1]]
def front(p):
    r=hypot(*p)
    return 99+46*smooth((r-48)/220)-6*smooth((r-265)/93)
def back(p):
    r=hypot(*p)
    return 50+42*smooth((r-78)/123)-9*smooth((r-230)/110)
def casting():
    M=Mesh('01   Forged wheel  |  five split pairs')
    A=[];B=[]
    for r,d,m in [(355,139,silver),(355.7,138.7,edge),(356.25,138,edge),(356.5,137,edge),(356.5,128,graphite),(353,83,graphite)]:
        loop=M.loop(circle(r,320),d)
        if not A:A.append(loop)
        else:M.join(prev,loop,m)
        prev=loop
    B.append(loop)
    for i in range(10):
        a=pi*i/5
        outer,mid,deep=[list(map(lambda p:rot(p,a),opening(i%2,k))) for k in range(3)]
        def section(P,Q,t,off,mat):
            L=M.loop([pt(mix(p,q,t),front(p)+off) for p,q in zip(P,Q)])
            if mat:M.join(rings[-1],L,mat)
            rings.append(L)
        rings=[]
        section(outer,mid,0,0,None)
        A.append(rings[-1])
        section(outer,mid,.11,-.22,edge)
        section(outer,mid,.2,-.9,edge)
        section(outer,mid,.26,-1.68,graphite)
        section(outer,mid,.3,-2.3,graphite)
        section(outer,mid,.95,-12,graphite)
        section(outer,mid,1,-14,graphite)
        L=M.loop(deep,back)
        if i%2:
            # A flat lug-seat shelf around the closed end of the keyhole.
            floor=M.loop([pt(mix(p,q,.04),74+(front(p)-91)*smooth((hypot(*p)-90)/55)) for p,q in zip(mid,deep)])
            M.join(rings[-1],floor,graphite)
            M.join(floor,L,graphite)
        else:
            M.join(rings[-1],L,graphite)
        B.append(L)
    for j in range(5):
        c=polar(75,tau*j/5)
        for n,(r,d,m) in enumerate([(8.25,front(c),silver),(7.6,front(c)-.35,edge),(6.5,front(c)-1.5,graphite),(6.15,80,dark),(6.15,50,dark)]):
            L=M.loop(circle(r,36,c),d)
            if not n:A.append(L)
            else:M.join(prev,L,m)
            prev=L
        B.append(L)
    for n,(r,d,m) in enumerate([(42,99,silver),(41.2,98.7,edge),(40.4,98,edge),(40.4,82,graphite),(36,50,inner)]):
        L=M.loop(circle(r,128),d)
        if not n:A.append(L)
        else:M.join(prev,L,m)
        prev=L
    B.append(L)
    M.patch(A,silver)
    M.patch(B,inner)
    cast=M.done(32)
    # Preserve continuous highlights across the machined conic face.
    mesh=cast.data
    normals=[(0,0,0)]*len(mesh.loops)
    for poly in mesh.polygons:
        if mesh.materials[poly.material_index]!=silver:continue
        for li in poly.loop_indices:
            x,y,z=mesh.vertices[mesh.loops[li].vertex_index].co/unit
            r=hypot(x,z)
            grad=(front((r+.1,0))-front((r-.1,0)))*5
            normals[li]=Vector((-grad*x/r,1,-grad*z/r)).normalized()
    mesh.normals_split_custom_set(normals)
    M=Mesh('02   Rolled lip and drop centre')
    M.lathe([(355,134),(353,135),(344,125),(328,103),(318,101),(315,100),(313,97),(312,94,inner),(312,85,inner),(311,83),(300,79),(298,76,inner),(297,70),(297,49),(298,43),(306,21),(307,16),(307,-106),(310,-128),(312,-133),(315,-135),(324,-135),(328,-133),(332,-129),(332,-116),(335,-114),(335,113),(348,119),(355,124)],graphite,320)
    M.done()
casting()
def tire():
    # Arc length across the crown, followed by the shoulder roll.
    def crown(u,depth=0):
        a=abs(u)
        if a<=115:
            y=a;r=460-3.8*(a/115)**2
            theta=.066*a/115
        else:
            theta=.066+(a-115)/37
            y=115+37*(sin(theta)-sin(.066))
            r=456.2+37*(cos(theta)-cos(.066))
        return (r-depth*cos(theta),math.copysign(y-depth*sin(theta),u))
    side=[(329,118),(333,127),(339,132),(348,134),(355,134),(358,135),(362,138),(368,139),(372,140),(375,142),(378,145),(384,150),(391,154),(399,157.7),(406,159.8),(413,160.8),(419,160.65),(425,159.2),(431,156.8),(435,154.9),(438,152.5),(440,150),(440.3,149),(439.6,148),(437,147),(435.7,146),(433,143)]
    M=Mesh('10   Radial casing  |  740 × 260')
    M.lathe(side+[(r,-y) for r,y in reversed(side)]+[(323,-116),(320,-111),(321,-105),(324,-101),(351,-113),(377,-129),(404,-141),(418,-139),(432,-124),(438,-103),(441,-65),(442,0),(441,65),(438,103),(432,124),(418,139),(404,141),(377,129),(351,113),(324,101),(321,105),(320,111),(323,116)],rubber,320)
    M.done()
    M=Mesh('11   Four rain channels')
    M.lathe([crown(j,8.6) for j in range(-156,157,6)]+[(414,133),(426,86),(434,0),(426,-86),(414,-133)],groove,256)
    M.done()
    rng=random.Random(361)
    N=72
    spacing=[rng.choice((.94,.985,1,1.055,1.08)) for i in range(N)]
    pitches=np.cumsum([0]+spacing)*tau*460/sum(spacing)
    M=Mesh('12   Shoulders  |  transverse cuts and sipes')
    def block(rows):
        # left/right edges, following the tread curvature
        def shell(d,inset):
            l=[];h=[]
            for i,(u,a,b) in enumerate(rows):
                u+=math.copysign(inset,rows[1][0]-rows[0][0])*(int(i==0)-int(i==len(rows)-1))
                r,y=crown(u,d)
                l.append(pt(polar(r,(a+inset)/460),y))
                h.append(pt(polar(r,(b-inset)/460),y))
            return M.loop(l),M.loop(h)
        a,b=shell(0,.62)
        M.join(a,b,tread,False)
        prev=a+b[::-1]
        for d,sh,ma in [(.22,.18,tread),(.67,0,tread),(9.45,-.3,band)]:
            a,b=shell(d,sh)
            M.join(prev,a+b[::-1],ma)
            prev=a+b[::-1]
        M.join(a,b,groove,False)
    for sign in (1,-1):
        for i,(q,w) in enumerate(zip(pitches,pitches[1:])):
            offset=10 if sign<0 else 0
            q+=offset;w+=offset
            rows=[]
            for u in [85,88,94,101,109,115,119,123,127,131,135,139,143,147,151,155,158,160]:
                sweep=5*sin((u-85)/75*pi*.82)+.5
                gap=2.6+.65*smooth((u-136)/18)
                sipe=.58 if 95<u<144 else -.28
                rows.append((sign*u,q+sweep+gap,(q+w)*.5+sweep-sipe,(q+w)*.5+sweep+sipe,w+sweep-gap))
            block([(u,a,b) for u,a,b,c,d in rows])
            block([(u,c,d) for u,a,b,c,d in rows])
    M.done(19)
    M=Mesh('13   Directional centre ribs')
    for j,(u0,u1) in enumerate([(-73,-33),(-22,22),(33,73)]):
        for q,w in zip(pitches,pitches[1:]):
            rows=[]
            for k in range(12):
                t=k/11
                u=u0+(u1-u0)*t
                sweep=[17+21*t*t,10-24*t+4*sin(pi*t),-12-22*t+8*sin(t*pi)][j]
                gap=[.56+1.83*(1-t)**3,.6+.46*t,.62+2*t**4][j]
                rows.append((u,q+sweep+gap,w+sweep-gap))
            block(rows)
    M.done(19)
    M=Mesh('14   Bead protector and mould seams')
    def sy(r):
        return float(np.interp(r,[p[0] for p in side[:23]],[p[1] for p in side[:23]]))
    for sign in (1,-1):
        for r,w,h,m in [(361,1,.7,band),(369,.58,.65,rubber),(375,1,.84,rubber),(391,.45,.36,rubber),(425,.53,.56,band),(429,.85,.74,rubber),(433,1,.75,rubber),(438,.48,.76,band)]:
            M.lathe([(r+w*x,sign*(sy(r+w*x)+h*y)) for x,y in [(-1,-.4),(-.84,.57),(-.6,.9),(.6,.9),(.84,.57),(1,-.4)]],m,256)
    M.done()
    M=Mesh('15   Moulded sidewall fluting')
    for side_sign in (1,-1):
        for sector in (0,pi):
            for k in range(448):
                t=sector+radians(19+142*k/448)
                low=391+32*(1-smooth(min(k,447-k)/15))
                loops=[]
                for r in [low+(425-low)*i/5 for i in range(6)]:
                    phi=t+.00085*(425-r)
                    loops.append(M.loop([pt(polar(r,phi+x/410),side_sign*(sy(r)+d)) for x,d in [(-1.19,-.56),(-.99,.25),(.10,.76),(.99,.25),(1.19,-.56)]]))
                    if len(loops)>1:M.join(loops[-2],loops[-1],band)
                M.face(loops[0],band);M.face(loops[-1],band)
    M.done(28)
    M=Mesh('16   Shoulder mould marks')
    for side_sign in (1,-1):
        for i,(q,w) in enumerate(zip(pitches,pitches[1:])):
            a=(q+10*(side_sign<0)+.79*(w-q)+4.3)/460
            r,y=crown(151)
            center=polar(r,a)
            M.lathe([(1.44,side_sign*(y-1.6)),(1.38,side_sign*(y+.58)),(1.1,side_sign*(y+.88)),(.81,side_sign*(y+.93))],rubber,10,center,True)
    M.done()
tire()
def hardware():
    M=Mesh('03   Counterbored lug seats')
    for i in range(5):
        c=polar(72,(i+.5)*tau/5)
        M.lathe([(17,63),(19,74),(19,76),(18,77),(16,77),(15,76),(14,75),(11,75),(11,64)],bolt,52,c)
        M.lathe([(14.7,73),(14.7,78),(14,78.6),(12,78.6),(11.7,77),(11.7,73)],steel,52,c)
        M.lathe([(12.8,69),(12.8,84),(11.3,85.6)],bolt,6,c,True,phase=i*1.45)
        M.lathe([(10,85),(10,85.7),(9.4,86.4),(8.5,86.4),(8,85.8),(8,85)],iron,40,c)
        M.lathe([(6.6,48),(6.6,91)],dark,32,polar(75,i*tau/5),True)
    M.done()
    M=Mesh('04   Hub bezel')
    M.lathe([(39.8,78),(39.8,99),(39.4,100.5),(38.3,101.6),(36,102.2),(35.4,101.7),(35,100),(35,79)],edge)
    M.lathe([(36,78),(36,101),(35.4,102),(34.5,102.5),(33.8,102),(33.6,101),(33.6,80)],dark)
    M.done()
    enamel=mat('Richter vitreous roundel',.2,.19,.24,.32)
    badge_path=next((p for p in (D.parents[2]/'engine/page/brands/richter-badge.webp', D/'refs/brand/richter-badge.webp') if p.exists()), D.parents[2]/'engine/page/brands/richter-badge.webp')
    im=bpy.data.images.load(str(badge_path))
    # Use a core glTF image format for the embedded badge.
    src=im
    w,h=src.size
    im=bpy.data.images.new('richter-badge',w,h,alpha=True)
    pixels=np.empty(4*w*h,dtype=np.float32)
    src.pixels.foreach_get(pixels)
    im.pixels.foreach_set(pixels)
    im.update()
    bpy.data.images.remove(src)
    texture(enamel,im)
    M=Mesh('05   Richter roundel')
    M.lathe([(34.7,99),(34.7,102),(34,102.7),(32,103.05),(28,103.5),(20,104.1),(10,104.4),(3,104.5)],enamel,128,caps=True)
    M.done(44,uv=lambda x,z:(.5+x/78.6,.5+z/78.6))
    M=Mesh('06   Valve stem')
    c=(0,-311)
    M.lathe([(9,86),(10,91),(10,95),(8,99),(7,100),(6,108)],band,44,c,True)
    M.lathe([(6.7,99),(6.7,102),(5,104),(5,117),(4.4,118)],steel,32,c,True)
    M.lathe([(5.7,111),(5.7,122),(4.5,123.2)],bolt,16,c,True)
    for d in [104,107,109,112,118]:
        M.lathe([(4,d),(5.8,d),(6,d+.7),(5.8,d+1.1),(4,d+1.1)],steel,32,c)
    M.lathe([(3.65,122.6),(3.65,123.6),(3.1,124),(2.45,124),(2.45,122.6)],steel,24,c)
    # A slight radial lean to the valve stem.
    M.v=[(x,d,z+max(0,d-94*unit)*.32) for x,d,z in M.v]
    M.done()
hardware()
def brakes():
    track=mat('Honed rotor track',.36,.78,.385)
    # Radial UV and a packed one-dimensional scan of lathe marks.
    rng=np.random.default_rng(159)
    vals=np.interp(np.arange(1024),np.arange(0,1024,94),rng.uniform(-.05,.045,11))+rng.normal(.0,.039,1024)+.61
    vals+=np.repeat(rng.normal(0,.026,256),4)
    vals[::43]-=.11
    pix=np.ones((8,1024,4),dtype=np.float32)
    pix[:,:,:3]=vals[None,:,None]*np.array([1.035,1,.96])
    im=bpy.data.images.new('Rotor finish',1024,8,alpha=False)
    im.pixels.foreach_set(pix.ravel());im.update()
    texture(track,im)
    M=Mesh('20   Ventilated rotor  |  swept faces')
    for sign in [1,-1]:
        M.lathe([(135,3+sign*7),(232,3+sign*7),(233.5,3+sign*8),(233.5,3+sign*18),(232.6,3+sign*19),(224.8,3+sign*19,steel),(223.7,3+sign*19.6,track),(139,3+sign*19.6,steel),(137.7,3+sign*19.2),(135,3+sign*18)],iron,256)
    M.done(32,uv=lambda x,z:((hypot(x,z)-133)/104,.5))
    M=Mesh('21   Cooling vanes')
    for i in range(52):
        a=i*tau/52
        P=[polar(r,a+v) for r,v in [(141,0),(180,.02),(231,.08),(231,.103),(180,.05),(141,.04)]]
        A=M.loop(P,-5);B=M.loop(P,11)
        M.face(A,iron);M.face(B,iron);M.join(A,B,iron)
    M.done(22,.77)
    M=Mesh('22   Bell and hub')
    M.lathe([(33,50),(110,50),(114,48),(117,45),(117,28),(120,26),(135,26),(137,24),(137,6),(132,5),(110,5),(105,10),(105,29),(33,29)],iron,176)
    M.lathe([(35,30),(35,12),(39,9),(64,9),(68,13),(68,28),(70,31)],bolt,96)
    for i in range(10):
        c=polar(125,(i+.5)*pi/5)
        M.lathe([(5.5,25),(6,26.4),(5.4,27.5)],bolt,24,c,True)
        M.lathe([(3.5,26.5),(3.7,28.1)],steel,6,c,True)
    M.done()
    def slab(M,P,d0,d1,m):
        A=M.loop(P,d0);B=M.loop(P,d1)
        M.face(A,m);M.join(A,B,m);M.face(B,m)
    M=Mesh('23   Brake pads')
    for sign in [1,-1]:
        pts=[polar(r,radians(90+i)) for r in [149,229] for i in (range(-42,43,3) if r==149 else range(42,-43,-3))]
        slab(M,pts,3+sign*19.65,3+sign*28,pad)
        slab(M,pts,3+sign*28,3+sign*32,bolt)
    M.done(26,.95)
    outline=[(143,-166),(145,-52),(151,-32),(151,32),(145,53),(143,166),(149,183),(162,195),(175,193),(194,171),(208,150),(225,122),(240,88),(248,51),(252,19),(252,-19),(248,-51),(240,-88),(225,-122),(208,-150),(194,-171),(175,-193),(162,-195),(149,-183)]
    M=Mesh('24   Cobalt fixed caliper')
    for sign in [1,-1]:
        slab(M,outline,3+sign*31,3+sign*53,blue)
        for z in (-1,1):
            slab(M,[(x,z*v) for x,v in [(154,181),(174,164),(192,144),(204,127),(213,112),(227,77),(232,60),(235,46),(245,48),(235,88),(216,129),(193,162),(165,187)]],-42,48,blue)
    M.done(28,5.4)
    M=Mesh('25   Bridge towers')
    for z in (-1,1):
        slab(M,[(x,z*v) for x,v in [(238,24),(239,15),(249,14),(251,42),(245,77),(239,97),(224,125),(215,124),(229,84),(235,52)]],-40,46,blue)
        slab(M,[(x,z*v) for x,v in [(148,3),(143,66),(152,81),(158,83),(166,76),(183,68),(191,68),(211,79),(207,116),(179,149),(150,152),(149,173),(163,186),(178,174),(198,148),(216,113),(227,81),(231,64),(227,34),(223,26),(221,3)]],52,66,blue)
        slab(M,[(x,z*v) for x,v in [(155,84),(169,79),(198,85),(194,110),(179,133),(154,139)]],55,57,blue2)
        slab(M,[(x,z*v) for x,v in [(157,90),(171,86),(190,89),(183,111),(158,121)]],57,59,bolt)
        slab(M,[(x,z*v) for x,v in [(150,25),(157,27),(170,35),(171,47),(165,60),(153,67)]],65,69,blue)
    slab(M,[(149,-27),(149,27),(163,37),(215,34),(225,24),(225,-24),(215,-34),(163,-37)],52,69,blue)
    # Tapered central bridge, rounded recesses next to the pad windows.
    outline=[(144,0),(146,31),(151,58),(160,73),(174,69),(194,59),(212,57),(220,52),(228,30),(230,0)]
    outline+= [(x,-v) for x,v in outline[-2:0:-1]]
    last=None
    for scale,d in [(1,60),(.99,65),(.96,68),(.89,70),(.72,71.2)]:
        border=M.loop([(187+(x-187)*scale,v*scale) for x,v in outline],d)
        if last is None:M.face(border,blue)
        else:M.join(last,border,blue)
        last=border
    M.face(last,blue)
    M.done(26,3.5)
    M=Mesh('26   Caliper bridge hardware')
    for sign in [1,-1]:
        for x,z in [(236,52),(210,117),(170,169)]:
            c=(x,sign*z)
            M.lathe([(4.5,51),(4.5,56),(4.2,57)],blue2,30,c,True)
            M.lathe([(3.1,56),(3.1,58),(2.9,59)],steel,24,c,True)
            M.lathe([(1.7,58),(1.7,59.2)],bolt,6,c,True)
        for z in (46,117):
            c=(174,z*sign)
            M.lathe([(29,-49),(29,-58),(27,-62),(22,-63),(20,-62)],blue,60,c,True)
    M.done()
    M=Mesh('27   Pad retainers and cross pins')
    for k in [-1,1]:
        for x,z in [(181,92),(181,116)]:
            M.lathe([(6,55),(6,60),(4.9,61)],iron,32,(x,k*z),True)
            M.lathe([(3,60),(3,61.3)],bolt,6,(x,k*z),True)
        slab(M,[(x,k*z) for x,z in [(176,90),(177,84),(184,84),(186,90),(185,114),(181,120),(176,118)]],60,62,bolt)
        for z in [89,92,94,112,115]:
            slab(M,[(x,k*v) for x,v in [(175,z),(186,z),(186,z+1.5),(175,z+1.5)]],61,63,steel)
        slab(M,[(x,k*z) for x,z in [(238,19),(247,19),(253,31),(247,62),(244,79),(239,89),(234,85),(241,52)]],44,51,blue2)
        for z in [35,71]:
            x=247 if z==35 else 239
            M.lathe([(5.5,47),(5.5,53),(4,54)],bolt,24,(x,z*k),True)
            M.lathe([(3.5,53),(3.5,54.2)],steel,6,(x,z*k),True)
    M.done(28,.7)
brakes()
def studio():
    # A separate proof rig, excluded from the asset files.
    rig=bpy.data.collections.new('Lighting test')
    s.collection.children.link(rig)
    camera=bpy.data.cameras.new('Portrait')
    cam=bpy.data.objects.new('Portrait',camera)
    rig.objects.link(cam);s.camera=cam
    world=bpy.data.worlds.new('Soft grey')
    s.world=world;world.use_nodes=True
    world.node_tree.nodes['Background'].inputs[0].default_value=(.27,.27,.27,1)
    def point(o,v):
        o.location=v
        o.rotation_euler=(-Vector(v)).to_track_quat('-Z','Y').to_euler()
    def box(pos,energy,w,h,color):
        data=bpy.data.lights.new('Strip','AREA')
        data.energy=energy;data.shape='RECTANGLE'
        data.size=w;data.size_y=h;data.color=color
        o=bpy.data.objects.new('Strip',data);rig.objects.link(o)
        point(o,pos)
    box((.7,.88,1.3),52,1.0,1.45,(1,.99,.97))
    box((-.95,.52,.4),19,.48,1.5,(.85,.9,1))
    box((.3,-.48,.92),35,1.15,.55,(1,1,1))
    box((-.4,1,-.38),10,1,.36,(1,.95,.91))
    def render(pos,name,scale=.824):
        point(cam,pos)
        camera.type='ORTHO';camera.ortho_scale=scale
        s.render.filepath=str(proof/(name+'.png'))
        bpy.ops.render.render(write_still=True)
    render((0,3,0),'face')
    render((1.97,3,.09),'angle',.824)
    if 'back' in sys.argv:render((2,-1.3,.85),'rear',.89)
def deliver():
    bpy.context.preferences.filepaths.save_version=0
    s.world=bpy.data.worlds.new('Neutral')
    s.world.color=(.32,.32,.32)
    from mathutils import Quaternion
    for area in bpy.context.screen.areas:
        if area.type=='VIEW_3D':
            sp=area.spaces.active
            sp.region_3d.view_distance=1.25
            sp.region_3d.view_rotation=(-Vector((.57,1,.12))).to_track_quat('-Z','Y')
            sp.region_3d.view_perspective='ORTHO'
            sp.clip_start=.001
            sp.shading.color_type='MATERIAL'
            sp.shading.studio_light='paint.sl'
            sp.overlay.show_overlays=False
    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=str(D/'wheel_unit.blend'),compress=True)
    bpy.ops.export_scene.gltf(filepath=str(D/'wheel_unit.glb'),export_format='GLB',export_apply=True,export_image_format='AUTO',export_yup=True)
if 'export' in sys.argv:deliver()
if 'proof' in sys.argv:studio()
