"""Steiner 990 | wheel masters. blender -b -t 2 --factory-startup -P wheel_unit.py -- OUTPUT"""
import bpy, bmesh, sys
from math import *
from pathlib import Path
from mathutils import Vector,geometry
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
root = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
root.mkdir(parents=True, exist_ok=True)
scratch=root/'wheel_preview'
scratch.mkdir(exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc=bpy.context.scene
sc.unit_settings.system='METRIC'
sc.render.engine='CYCLES'
sc.cycles.device='GPU'
gpu=bpy.context.preferences.addons['cycles'].preferences
gpu.compute_device_type='OPTIX'
gpu.refresh_devices()
for dev in gpu.devices:
    dev.use=dev.type=='OPTIX'
    if dev.use:print(dev.name,dev.type,flush=True)
sc.cycles.samples=32
sc.cycles.use_denoising=True
sc.cycles.max_bounces=7
sc.render.resolution_percentage=100
sc.render.resolution_x=sc.render.resolution_y=1254
sc.view_settings.view_transform='AgX'
sc.view_settings.look='AgX - Medium High Contrast'
sc.world=bpy.data.worlds.new('Soft daylight')
sc.world.use_nodes=True
sc.world.node_tree.nodes['Background'].inputs[0].default_value=(.115,.115,.115,1)
def collection(name,parent):
    c=bpy.data.collections.new(name)
    parent.children.link(c)
    return c
wheel=collection('Wheel',sc.collection)
def shader(m):
    return m.node_tree.nodes.get('Principled BSDF')
def mat(name,color,metallic=0,rough=.38,coat=0,grain=0,dist=.00005):
    m=bpy.data.materials.new(name)
    if isinstance(color,(int,float)):color=(color,)*3
    m.diffuse_color=(*color,1)
    m.metallic=metallic
    m.roughness=rough
    m.use_nodes=True
    b=shader(m)
    for n,v in [('Base Color',m.diffuse_color),('Metallic',metallic),('Roughness',rough),('Coat Weight',coat),('Coat Roughness',.185)]:
        b.inputs[n].default_value=v
    if grain:
        nt=m.node_tree
        tex=nt.nodes.new('ShaderNodeTexCoord');tex.location=(-950,-50)
        noise=nt.nodes.new('ShaderNodeTexNoise');noise.location=(-720,0)
        noise.inputs['Scale'].default_value=grain
        noise.inputs['Detail'].default_value=2
        bp=nt.nodes.new('ShaderNodeBump');bp.location=(-290,-20)
        bp.inputs['Distance'].default_value=dist
        bp.inputs['Strength'].default_value=.53
        nt.links.new(tex.outputs['Object'],noise.inputs[0])
        nt.links.new(noise.outputs['Fac'],bp.inputs['Height'])
        nt.links.new(bp.outputs[0],b.inputs['Normal'])
    return m
black=mat('Obsidian | clear lacquer',(.006,.0065,.0075),.42,.22,.36)
alloy=mat('Diamond turned | bright alloy',(.73,.74,.76),.79,.286,.13,5200,.000006)
iron=mat('Black oxide',.022,.71,.32)
bell=mat('Anodised graphite',(.013,.012,.013),.64,.36)
steel=mat('Satin titanium',(.40,.378,.35),.85,.33,.09,2400,.000012)
edge=mat('Steel | bright chamfer',.57,.91,.215)
yellow=mat('Caliper | sunflower enamel',(1,.595,.001),.13,.263,.29,950,.000013)
ochre=mat('Caliper | warm recess',(.68,.31,.001),.19,.315,.25)
pad=mat('Carbon pads',.028,.24,.57)
void=mat('Vents',.004,.08,.67)
tyre=mat('Road compound',(.019,.0195,.0215),0,.59,0,2400,.000086)
side=mat('Vulcanised satin',(.012,.0125,.014),.015,.53,0,2600,.00005)
grain=mat('Sidewall | moulded stipple',(.018,.0185,.02),0,.56,0,1300,.00023)
channel=mat('Tread recesses',.009,0,.68,0,1900)
carbon=mat('Carbon ceramic | silicon carbide',(.145,.137,.134),.26,.56,0,1500,.000074)
for compound,low,high in [(grain,.003,.028),(tyre,.01,.032),(side,.005,.021)]:
    nt=compound.node_tree
    noise=nt.nodes.get('Noise Texture')
    col=nt.nodes.new('ShaderNodeValToRGB');col.location=(-330,340)
    el=col.color_ramp.elements
    el[0].position=.352;el[0].color=(low,low,low,1)
    el[1].position=.664;el[1].color=(high,high,high*1.04,1)
    nt.links.new(noise.outputs[0],col.inputs[0])
    nt.links.new(col.outputs[0],shader(compound).inputs[0])
    shader(compound).inputs['Specular IOR Level'].default_value=.235
nt=carbon.node_tree
b=shader(carbon)
tex=nt.nodes.get('Texture Coordinate')
vor=nt.nodes.new('ShaderNodeTexVoronoi');vor.location=(-710,370)
vor.feature='DISTANCE_TO_EDGE'
vor.inputs['Scale'].default_value=188
nt.links.new(tex.outputs['Object'],vor.inputs[0])
mix=nt.nodes.new('ShaderNodeMath');mix.operation='MULTIPLY_ADD';mix.location=(-490,370)
mix.inputs[1].default_value=.72
nt.links.new(vor.outputs[0],mix.inputs[0]);nt.links.new(nt.nodes.get('Noise Texture').outputs[0],mix.inputs[2])
ramp=nt.nodes.new('ShaderNodeValToRGB');ramp.location=(-290,400)
c=ramp.color_ramp
c.elements[0].position=.255;c.elements[0].color=(.04,.037,.033,1)
c.elements[1].position=.94;c.elements[1].color=(.235,.224,.213,1)
nt.links.new(mix.outputs[0],ramp.inputs[0]);nt.links.new(ramp.outputs[0],b.inputs[0])
gold=mat('Champagne gold',(.8,.545,.245),.86,.21)
jewel=mat('Steiner | enamel',.18,.19,.365,.16)
import subprocess
subprocess.run(["magick",str(Path(__file__).resolve().parents[3]/"engine/page/brands/steiner-badge.webp"),str(scratch/"crest.png")],check=True)
im=bpy.data.images.load(str(scratch/'crest.png'))
im.pack()
it=jewel.node_tree.nodes.new('ShaderNodeTexImage')
it.image=im;it.location=(-420,400)
jewel.node_tree.links.new(it.outputs['Color'],shader(jewel).inputs[0])
def circle(r,n=256,x=0,z=0,phase=0):
    return [(x+r*cos(phase+tau*i/n),z+r*sin(phase+tau*i/n)) for i in range(n)]
def rot(q,a):
    x,z=q
    return x*cos(a)+z*sin(a),z*cos(a)-x*sin(a)
def oriented(p):
    return p if sum(x*b-z*a for (x,z),(a,b) in zip(p,p[1:]+p[:1]))>0 else p[::-1]
def inset(p,r):
    pts=list(map(Vector,p))
    def norm(i):
        d=pts[i%len(pts)]-pts[i-1]
        return Vector((-d.y,d.x)).normalized()
    return [tuple(pt+(norm(i)+norm(i+1))*r/max(.12,1+norm(i).dot(norm(i+1)))) for i,pt in enumerate(pts)]
def soften(p,times=2,k=.23):
    for _ in range(times):
        p=[(x*(1-t)+u*t,z*(1-t)+v*t) for (x,z),(u,v) in zip(p,p[1:]+p[:1]) for t in (k,1-k)]
    return p
def corners(p,n=6):
    # quadratic roundovers, third coordinate gives fillet runout
    out=[]
    for i,(x,z,r) in enumerate(p):
        b=Vector((x,z))
        if not r:out.append(tuple(b));continue
        a=b+(Vector(p[i-1][:2])-b).normalized()*r
        c=b+(Vector(p[(i+1)%len(p)][:2])-b).normalized()*r
        out.extend(tuple(a.lerp(b,t).lerp(b.lerp(c,t),t)) for t in (j/n for j in range(n+1)))
    return out
def xyz(p,d):
    return (-p[0]*.001,d*.001,p[1]*.001)
class Mesh:
    def __init__(self):
        self.v=[];self.f=[];self.ids=[];self.mats=[]
    def verts(self,v):
        start=len(self.v);self.v.extend(v)
        return list(range(start,len(self.v)))
    def ring(self,p,d):
        return self.verts(xyz(pt,d(*pt) if callable(d) else d) for pt in p)
    def face(self,ids,m):
        if m not in self.mats:self.mats.append(m)
        self.f.append(ids);self.ids.append(self.mats.index(m))
    def bridge(self,a,b,m,closed=True):
        for j in range(0 if closed else 1,len(a)):
            self.face((a[j-1],a[j],b[j],b[j-1]),m)
    def turn(self,profile,m,n=256,x=0,z=0,phase=0):
        loops=[self.ring(circle(r,n,x,z,phase),d) for r,d in profile]
        for i,row in enumerate(loops):
            self.bridge(loops[i-1],row,m[i] if isinstance(m,list) else m)
    def stud(self,x,z,d,r,h,m,n=36,bevel=.45,phase=0):
        f=min(h*.43,r*.4,bevel)
        rows=[self.ring(circle(R,n,x,z,phase),D) for R,D in [(r,d),(r,d+h-f),(r-f,d+h)]]
        self.face(rows[0],m);self.face(rows[-1],m)
        for a,b in zip(rows,rows[1:]):self.bridge(a,b,m)
    def fill(self,loops,m):
        ps=[];fs=[];idx=[]
        for row in loops:
            fs.append(list(range(len(idx),len(idx)+len(row))))
            idx.extend(row)
            ps.extend(Vector((-self.v[i][0]*1e3,self.v[i][2]*1e3)) for i in row)
        verts,_,tri,ids,_,orig=geometry.delaunay_2d_cdt(ps,[],fs,1,.00005)
        assert all(ids), [tuple(v) for v,li in zip(verts,ids) if not li][:8]
        for face,inside in zip(tri,orig):
            if len(inside)==1:self.face(tuple(idx[ids[i][0]] for i in face),m)
    def panel(self,loops,layers,depth,front,back=None):
        # Each aperture is swept in depth, positive offsets expand the casting.
        stack=[]
        for j,outline in enumerate(loops):
            p=oriented(outline)
            rows=[]
            for width,d,m in layers:
                row=self.ring(inset(p,width if j else -width) if width else p,lambda x,z:depth(x,z)+d)
                if rows:self.bridge(rows[-1],row,m)
                rows.append(row)
            stack.append(rows)
        for i,mat in [(0,front),(-1,back or front)]:
            ends=[s[i] for s in stack]
            if len(ends)==1:self.face(ends[0],mat)
            else:self.fill(ends,mat)
    def finish(self,role,label,sharp=33):
        name=unit+' | '+label
        me=bpy.data.meshes.new(name)
        me.from_pydata(self.v,[],self.f)
        for m in self.mats:me.materials.append(m)
        me.polygons.foreach_set('material_index',self.ids)
        me.update()
        bm=bmesh.new();bm.from_mesh(me)
        bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
        for e in bm.edges:
            e.smooth=e.calc_face_angle(3.14)<radians(sharp)
        for f in bm.faces:f.smooth=True
        bm.to_mesh(me);bm.free();me.update()
        ob=bpy.data.objects.new(name,me);group.objects.link(ob)
        ob.parent=pivot
        ob['wheel_role']=role
        ob['motion']='fixed' if role=='caliper' else 'rolling'
        return ob
def tire():
    m=Mesh()
    # The sidewall and shoulder share a circular transition into the crown.
    W=H-30
    def crown(y):return R-3.6*(y/W)**2
    def shoulder(t):return W+22*sin(t),crown(W)-22*(1-cos(t))-1.6*sin(t)
    top=shoulder(1.14)
    outer=[(R-8.8,0),(R-9.5,.35*H),(R-11,.66*H),(R-13,W),(R-14,W+8),(R-19,W+13),(top[1]-2,top[0]-3),
           (top[1]-.45,top[0]-.9),(top[1]-.6,top[0]+.35),(R-22,H-8),(R-24,H-7),(R-25,H-6.5),
           (R-25.3,H-6),(R-25.8,H-5.9),(R-26.2,H-6.1),(R-26.7,H-6.3)]
    bead=A+22
    outer+=[(r,H-6.3*(1-t)**2) for t in [j/14 for j in range(1,15)] for r in [R-26.7-(R-26.7-bead)*t]]
    outer.extend([(bead-.35,H-.65),(bead-1,H-.75),(bead-1.6,H-.3),(bead-2.2,H-.28),(A+11,H-1),(A+7,H-2.5),
                  (A+3,H-5),(A+1,H-7),(A-2,H-12),(A-7,H-17),(A-7,H-29),(A+9,H-20),(A+25,H-12),(R-33,H-17),(R-25,H-25),(R-21,W),(R-20,H*.45)])
    profile=outer+[(r,-y) for r,y in reversed(outer[1:])]
    m.turn(profile,[grain if bead<=r<=R-26.7 else side if r<=R-22 else channel for r,y in profile],384)
    for s in (-1,1):
        for dr in (5.6,8.2):
            y=H-(3.38 if dr<7 else 1.96)
            m.turn([(A+dr+.44*cos(i*pi/5),s*(y+.44*sin(i*pi/5))) for i in range(10)],side,320)
    m.finish('tire','Carcass and moulded sidewalls')
    m=Mesh()
    # Blocks use a wrapped grid so shoulder channels follow the rolled profile.
    def block(rows,a,pitch,shift,width,lip):
        grid=[]
        for t,y,r in rows:
            u=a+shift(t)/R;g=width(t)/R/2
            h=min(lip,width(t)*.28)
            row=[(u+g,r-10),(u+g,r-h),(u+g+.28*h/R,r-.3*h),(u+g+h/R,r)]
            if lip>.5:
                slit=.01+.5*min(1,max(0,(t-.48)*3))
                mid=u+pitch*.5
                row.extend([(u+pitch*.25,r),(mid-slit/R,r),(mid,r-1.5*slit),(mid+slit/R,r),(u+pitch*.75,r)])
            else:row.extend((u+pitch*f,r) for f in (.25,.5,.75))
            row.extend([(u+pitch-g-h/R,r),(u+pitch-g-.28*h/R,r-.3*h),(u+pitch-g,r-h),(u+pitch-g,r-10)])
            grid.append(m.verts(xyz((rad*sin(ang),rad*cos(ang)),y) for ang,rad in row))
        for i in range(1,len(grid)):
            p,q=grid[i-1],grid[i]
            for j in range(len(p)):
                m.face((p[j-1],p[j],q[j],q[j-1]),channel if j in (0,1,len(p)-1) else tyre)
        for row in (grid[0],grid[-1]):m.face(row,channel)
    P=tau/N
    g1,g2=H*.163,H*.487
    for s in (-1,1):
        low=g2+4.7
        rows=[(0,low,crown(low)-1.35),(.009,low+.4,crown(low)-.43),(.023,low+1.4,crown(low))]
        for j in range(1,6):
            y=low+(W-low)*j/5
            rows.append(((y-low)/(W-low+25),y,crown(y)))
        rows.extend(((W-low+25*j/10)/(W-low+25),*shoulder(j*.114)) for j in range(1,11))
        rows=[(t,y*s,r) for t,y,r in rows]
        for i in range(N):
            block(rows,P*(i+.16*s),P,lambda t:8*t-10.5*t*t,lambda t: .35+4.45*min(1,t*5.7),.73)
    # Narrow sipes in each centre rib are offset across the tread.
    for k,(lo,hi) in enumerate([(-g2+4.7,-g1-5.2),(-g1+5.2,g1-5.2),(g1+5.2,g2-4.7)]):
        rows=[]
        for t in (0,.012,.038,.19,.34,.46,.5,.54,.66,.81,.962,.988,1):
            y=lo+(hi-lo)*t
            rows.append((t,y,crown(y)-(1.1 if t in (0,1) else .29 if t in (.012,.988) else 0)))
        for i in range(N):
            block(rows,P*(i+(.25+2.95/(R*P) if k==1 else .27*k)),P,lambda t:2.95*sin(pi*t)*(-1)**k,lambda t:.001+max(0,1-3.35*min(t,1-t))*1.25,.13)
    m.finish('tire','Four channels • swept shoulders and siped ribs',31)
def rim():
    # Deep drop centre barrel with rolled retaining flanges.
    m=Mesh()
    out=[(0,0),(.35,-.55),(.35,-2),(0,-3),(-1.5,-4.5),(-10,-6),(-12,-8),(-13,-11),(-13,-35),
         (-14,-42),(-22,-59),(-23,-65),(-23,-78),(-14,-99),(-13,-108),
         (-13,-2*F+13),(-12,-2*F+9),(-10,-2*F+7),(-1,-2*F+5),(0,-2*F+4),(0,-2*F+1),
         (-1,-2*F),(-26,-2*F),(-28,-2*F+1),(-28,-2*F+4),(-27,-2*F+5),(-21,-2*F+7),(-20,-2*F+16),
         (-20,-2*F+19),(-20,-119),(-21,-109),(-29,-80),(-29,-65),(-28,-57),(-22,-43),(-21,-38),
         (-21,-30),(-22,-28),(-22,-25),(-21,-24),(-18,-24),(-17,-22),(-17,-13),(-16,-9),(-11,-4),(-9,0)]
    m.turn([(A+r,F+y) for r,y in out],black,320)
    m.finish('rim','Rolled flange and stepped barrel')
    scale=A/489
    def face(x,z):
        t=min(1,max(0,(hypot(x,z)/scale-120)/348))
        return F-D*(1-t)**2*(1+.73*t)
    def arch(r,x,n):
        a=asin(x/r)
        return [(r*sin(a*(1-2*i/n)),r*cos(a*(1-2*i/n)),0) for i in range(1,n)]
    def radial(p,a=0):
        return [rot((x*scale,z*scale),a) for x,z in corners(p)]
    def line(x1,z1,x2,z2,n=24):
        return [(x1+(x2-x1)*i/n,z1+(z2-z1)*i/n,0) for i in range(1,n)]
    def reflect(p):return [(-x,z,r) for x,z,r in reversed(p)]
    # A single unbroken machined surface wraps around five pitchforks.
    star=[];slots=[];windows=[]
    for i in range(5):
        a=i*tau/5
        q=[(23.5,139,6)]+line(23.5,139,76,469.89,18)+[(76,469.89,8)]
        slots.append(radial(q+arch(476,76,16)+reflect(q),a))
        p=[(39,120,10)]+line(39,120,95.5,466.32,18)+[(95.5,466.32,8)]
        star+=[(*rot((x,z),a),r) for x,z,r in reflect(p)+[(-15,121,0),(0,121.3,0),(15,121,0)]+p]
        bound=pi/5-asin(95.5/476)
        star.extend((*rot((0,476),a+pi/5+bound*(2*j/40-1)),0) for j in range(1,40))
        x1,z1=rot((-40,120),pi/5);x2,z2=rot((-95.5,466.32),pi/5)
        p=[(x1,z1,13)]+line(x1,z1,x2,z2,18)+[(x2,z2,8)]
        windows.append(radial(p+arch(476,x2,40)+reflect(p),a+pi/5))
    m=Mesh()
    star=radial(star)
    m.panel([circle(A-.6,400),star]+slots,[(0,.82,None),(.24,.74,alloy),(.4,.51,alloy),(.4,-.74,black)],face,alloy,black)
    m.finish('spoke','Diamond cut • continuous face',42)
    m=Mesh()
    m.panel([circle(A-3,320),circle(60,160)]+slots+windows,[(.6,.06,None),(1.35,-.3,black),(1.92,-1.05,black),(2.25,-2.35,black),(3.52,-18,black),(3.3,-20.6,black),(2.5,-22,black)],lambda x,z:face(x,z)-max(0,min(1,(90-hypot(x,z))/17))*.55,black)
    m.finish('spoke','Five forked spars • piano black',42)
def hub():
    m=Mesh()
    d=F-D
    m.turn([(48,d-2),(48,d-9),(52,d-12),(55,B+18),(57,B+14),(68,B+14),(68,d-16),(67,d-6),(65,d-2),(62,d-.6),(61,d-.38),(60,d-1),(58,d-1),(57,d+.25),(55,d+1),(50,d+1)],black)
    m.turn([(43,d),(44,d+6),(46,d+7.5),(49,d+7.5),(54,d+3),(55,d+1),(55,d-4),(44,d-5)],iron)
    m.stud(0,0,d-5,44.8,14,bell,192,1.2)
    m.turn([(39,d+8),(39,d+11.3),(40,d+12),(43,d+12),(46,d+10),(46,d+6)],iron,192)
    for i in range(52):
        a=tau*i/52
        p=[rot(q,a) for q in [(-1.8,41.6),(-2.12,45.7),(-1.6,47.5),(1.6,47.5),(2.12,45.7),(1.8,41.6)]]
        m.panel([p],[(-.55,12.45,None),(0,11.9,iron),(0,7,iron)],lambda x,z:d,iron)
    m.stud(0,0,d+6,40.8,6.7,black,192,.65)
    m.stud(0,0,d+11.2,39.55,1.72,bell,192,.27)
    m.turn([(58,d-4),(58,d-.64),(59,d-.43),(62,d-.46),(64,d-.6),(64,d-5)],black,192)
    m.finish('hub','Centre lock • splines and seal')
    # Enamel shield fitted to the crest, with a polished metal return.
    m=Mesh()
    size=70
    def point(x,y):return ((x-256)*size/512,(256-y)*size/512)
    left=[(255,32),(213,33),(164,39),(104,55),(67,74),(65,102),(68,166),(76,225),(90,278),(113,330),(141,375),(170,410),(201,439),(234,463),(256,476)]
    p=[point(x,y) for x,y in soften(left+[(512-x,y) for x,y in reversed(left[1:-1])],1)]
    m.panel([p],[(0,14.48,None),(.27,14.18,gold),(.27,12.55,gold)],lambda x,z:d,jewel,gold)
    ob=m.finish('hub','Steiner • enamel shield')
    me=ob.data;uv=me.uv_layers.new(name='Crest')
    for l in me.loops:
        x,_,z=me.vertices[l.vertex_index].co
        uv.data[l.index].uv=(.5-x*1000/size,.5+z*1000/size)
def brake():
    m=Mesh()
    outer=207 if front else 198
    inner=125 if front else 122
    drill=[]
    for i in range(25):
        for j in range(4):
            rad=inner+(outer-inner)*(.222+.195*j)
            a=tau*(i+.21*j+.14*(i%2))/25
            drill.append(circle(2.18,16,*rot((0,rad),a)))
    rings=[circle(outer,320),circle(inner,256)]+drill
    for d in (B,B-24):
        m.panel(rings,[(-.36,0,None),(0,-.38,carbon),(0,-10.68,void),(-.36,-11,carbon)],lambda x,z:d,carbon)
    for i in range(72):
        a=tau*i/72
        vanes=[rot(q,a) for q in [(-2,inner+5),(2,inner+5),(7,inner+39),(21,outer-3),(16,outer-3),(3,inner+39)]]
        m.panel([vanes],[(0,-10.9,None),(0,-24.1,bell)],lambda x,z:B,bell)
    m.finish('rotor','Vented ceramic • cross drilled',32)
    m=Mesh()
    m.turn([(32,B+15),(33,B+17),(74,B+17),(79,B+15),(82,B+12),(95,B+5),(99,B+4),(inner-4,B+4),
            (inner-3,B+3),(inner-3,B+1),(inner,B),(inner,B-34),(inner-10,B-34),(inner-12,B-7),(92,B-6),(77,B+4),(33,B+4),(32,B+2)],bell)
    for r in (96,inner-6):
        m.turn([(r-.65,B+3),(r-.6,B+4),(r-.24,B+4.45),(r+.24,B+4.45),(r+.6,B+4),(r+.65,B+3)],iron)
    m.finish('rotor','Floating rotor • hat')
    m=Mesh()
    for i in range(10):
        a=tau*i/10;rad=inner-7
        p=[rot((x,rad+z),a) for x,z in soften([(-15,-6),(15,-6),(15,6),(-15,6)])]
        m.panel([p],[(-.45,6,None),(0,5.45,steel),(0,-5,iron)],lambda x,z:B,steel)
        p=[rot((x,rad+z),a) for x,z in [(-8,-8),(8,-8),(8,10),(-8,10)]]
        m.panel([p],[(-.9,7.8,None),(0,7.1,steel),(0,-4,iron)],lambda x,z:B,steel)
        for t in (-11,11,0):
            x,z=rot((t,rad),a);d=B+(7.7 if t==0 else 5.9);r=3.23 if t==0 else 1.08
            m.stud(x,z,d-.3,r,.74,iron,24,.22)
            m.stud(x,z,d+.35,r*.85,.57,steel,24,.21)
            m.stud(x,z,d+.87,r*.49,.12,bell,6,.09,a)
    m.finish('rotor','Retention clips and bobbins')
def caliper():
    m=Mesh()
    # The castings sit on opposite sides of the two axles.
    s=1 if front else -1
    k=.586 if front else .56
    h=1 if front else .84
    def shape(p):return [(s*sqrt(x*x+z*z*(1-h*h))*k,z*k*h) for x,z in p]
    def arc(r,a):return rot((r,0),radians(a))
    def sector(r1,r2,deg):
        return [arc(r1,i*deg/32) for i in range(-32,33)]+[arc(r2,-i*deg/32) for i in range(-32,33)]
    def cast(p,d1,d2,r,mat=yellow):
        layers=[(-r,d2,None),(-.5*r,d2-.134*r,mat),(-.134*r,d2-.5*r,mat),(0,d2-r,mat),
                 (0,d1+r,mat),(-.134*r,d1+.5*r,mat),(-.5*r,d1+.134*r,mat),(-r,d1,mat)]
        m.panel([p],layers,lambda x,z:B,mat)
    edgeR=207 if front else 198
    for d in [1,-49]:
        cast(shape(sector(139/k,202/k if front else 191/k,39)),d,d+12,1.8,pad)
    # Bridge the rotor at the outer diameter.
    bridge=[arc((edgeR+4)/k,i*(45 if front else 35)/32) for i in range(-32,33)]+[arc((edgeR+12)/k,-i*(45 if front else 35)/32) for i in range(-32,33)]
    m.panel([[(x*k*s,z*k) for x,z in bridge]],[(0,24,None),(0,-62,yellow)],lambda x,z:B,yellow)
    body=[(191,304),(210,315),(237,298),(277,261),(312,211),(345,153),(351,131),(370,111),
          (375,95),(366,75),(376,28),(376,-40),(368,-65),(377,-88),(364,-118),
          (346,-134),(315,-196),(269,-258),(215,-298),(194,-295),(194,-262),(206,-227),(205,-191),
          (220,-155),(237,-118),(245,-53),(247,23),(239,81),(223,120),(201,149),(186,166),(185,204),
          (195,221),(187,276)]
    cast(shape(soften(body)),10,32,3.3)
    cast(shape(soften(body)),-78,-45,3.2)
    for z in [-113,0,113]:
        x=285 if z else 303
        m.stud(*shape([(x,z)])[0],B+28,29 if z else 33,12,yellow,72,4)
    relief=[(213,229),(251,235),(277,222),(293,192),(295,166),(312,145),(321,103),(341,83),
            (338,59),(351,31),(352,-30),(337,-51),(337,-81),(315,-101),(312,-138),(293,-160),
            (283,-180),(254,-207),(225,-196),(224,-147),(247,-112),(252,-61),(260,0),(252,66),
            (232,135),(205,159),(203,206)]
    cast(shape(soften(relief)),27,42,3.5)
    cover=[(216,216),(264,218),(281,201),(310,143),(324,77),(332,0),(325,-75),(307,-140),
           (285,-183),(242,-185),(232,-176),(233,-150),(251,-119),(267,-89),(276,-40),(276,50),(263,99),(228,145),(212,163)]
    cast(shape(soften(cover)),35,48,2.35)
    for x,z in [(211,201),(233,-166)]:
        x,z=shape([(x,z)])[0]
        m.stud(x,z,B+25,11.5,19,yellow,48,1.65)
        m.stud(x,z,B+43.6,7.9,1.1,ochre,48)
        m.stud(x,z,B+43.9,6.3,2.65,yellow,32,1)
    for x,z in [(348,102),(348,-101)]:
        x,z=shape([(x,z)])[0]
        m.stud(x,z,B+25,13,11,yellow,60,2.5)
        m.stud(x,z,B+35.8,8.2,.62,ochre)
        m.stud(x,z,B+36,7.66,1,iron)
        m.stud(x,z,B+36.7,6.57,1.42,steel)
        m.stud(x,z,B+37.4,5.32,2.65,steel,6,.61)
        m.stud(x,z,B+39.88,2.93,.26,iron,6)
        m.stud(x,z,B+40.11,2.18,.11,bell,6)
    def nozzle(x,z,d,r,h,mat,n=24):
        rows=[m.verts(xyz((x+rx,z+off),d+ry) for rx,ry in circle(rad,n)) for rad,off in [(r,0),(r,h*.89),(.84*r,h)]]
        m.face(rows[0],mat);m.face(rows[-1],mat)
        for a,b in zip(rows,rows[1:]):m.bridge(a,b,mat)
    for z,sign,x in [(203,1,244),(-169,-1,263)]:
        x,z=shape([(x,z)])[0]
        for t,r,length,mat,n in [(0,11.2,14,yellow,32),(13,10.5,3,iron,32),(16,9,9,iron,6),(24,6.7,10,bell,28)]:
            nozzle(x,z+sign*t,B+35,r,sign*length,mat,n)
    m.finish('caliper','Opposed piston monobloc • bleed valves',40)
    m=Mesh()
    r=A-24
    m.turn([(44,B-86),(46,B-84),(140,B-84),(148,B-87),(r-18,B-87),(r-12,B-84),(r-7,B-84),(r-4,B-86),(r,B-86),(r,B-90),(r-6,B-90),(r-10,B-88),(r-16,B-91),(145,B-91),(139,B-88),(44,B-88)],void,288)
    m.finish('caliper','Stamped heat shield')
for front in [True,False]:
    unit='Front' if front else 'Rear'
    group=collection('Wheel.'+unit,wheel)
    pivot=bpy.data.objects.new('Wheel '+unit,None)
    pivot.empty_display_size=.025
    group.objects.link(pivot)
    H,R,A,N,D=(127.5,343,267,56,30) if front else (157.5,361,279.7,60,44)
    F=H-10
    B=F-(103 if front else 118)
    for f in (tire,rim,hub,brake,caliper):
        print(unit,f.__name__,flush=True)
        f()
# Both units are independently reusable at the origin. Only the front is shown on open.
rear=bpy.context.view_layer.layer_collection.children['Wheel'].children['Wheel.Rear']
fr=bpy.context.view_layer.layer_collection.children['Wheel'].children['Wheel.Front']
def show(is_front):
    rear.exclude=is_front;fr.exclude=not is_front
    bpy.context.view_layer.update()
def export():
    # glTF does not support the Cycles noise or Voronoi nodes.
    # Bake the four procedural finishes onto reusable 170 mm swatches.
    import numpy as np
    dim=.17
    tiles=[carbon,grain,side,tyre]
    for o in list(wheel.all_objects):
        if o.type!='MESH' or not any(m in tiles for m in o.data.materials):continue
        me=o.data
        uv=me.uv_layers.new(name='Finish')
        co=np.empty(len(me.vertices)*3,dtype=np.float32);me.vertices.foreach_get('co',co)
        indices=np.empty(len(me.loops),dtype=np.int32);me.loops.foreach_get('vertex_index',indices)
        points=co.reshape(-1,3)[indices]
        if tyre in list(me.materials):
            a=np.arctan2(-points[:,0],points[:,2])
            for f in me.polygons:
                v=a[f.loop_start:f.loop_start+f.loop_total]
                if v.max()-v.min()>pi:v[v<0]+=tau
            coords=np.stack([a*(13 if o.name.startswith('Front') else 14)/tau,points[:,1]/dim],axis=1)
        else:
            coords=points[:,[0,2]]/dim
        uv.data.foreach_set('uv',np.ascontiguousarray(coords+.5,dtype=np.float32).ravel())
    bpy.ops.object.select_all(action='DESELECT')
    bpy.ops.mesh.primitive_plane_add(size=dim)
    plane=bpy.context.object
    links=[]
    sc.cycles.samples=1
    for i,mat in enumerate(tiles):
        nt=mat.node_tree
        b=shader(mat)
        out=nt.nodes.get('Material Output')
        source=b.inputs[0].links[0].from_socket
        bake=nt.nodes.new('ShaderNodeEmission')
        nt.links.new(source,bake.inputs[0])
        nt.links.new(bake.outputs[0],out.inputs[0])
        tile=bpy.data.images.new('Finish '+str(i),width=512,height=512,alpha=False)
        tex=nt.nodes.new('ShaderNodeTexImage');tex.image=tile
        nt.nodes.active=tex
        plane.data.materials.clear();plane.data.materials.append(mat)
        bpy.ops.object.bake(type='EMIT',margin=0)
        tile.filepath_raw=str(scratch/('finish'+str(i)+'.png'))
        tile.file_format='PNG';tile.save();tile.pack()
        nt.nodes.remove(bake)
        nt.links.new(b.outputs[0],out.inputs[0])
        nt.links.new(tex.outputs[0],b.inputs[0])
        links.append((nt,tex,source,b))
    mesh=plane.data
    bpy.data.objects.remove(plane,do_unlink=True);bpy.data.meshes.remove(mesh)
    sc.cycles.samples=32
    bpy.ops.export_scene.gltf(filepath=str(root/'wheel_unit.glb'),export_format='GLB',export_extras=True,export_yup=True,export_cameras=False,export_lights=False)
    for nt,tex,source,b in links:
        tile=tex.image
        nt.nodes.remove(tex)
        nt.links.new(source,b.inputs[0])
        bpy.data.images.remove(tile)

export()
show(True)
bpy.context.preferences.filepaths.save_version=0
for area in bpy.context.screen.areas:
    if area.type=='VIEW_3D':
        v=area.spaces.active
        v.region_3d.view_distance=1.15;v.region_3d.view_rotation=(-Vector((.55,1,.14))).to_track_quat('-Z','Y')
        v.overlay.show_overlays=False
        v.shading.color_type='MATERIAL'
        v.shading.studio_light='paint.sl'
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=str(root/'wheel_unit.blend'),compress=True)
