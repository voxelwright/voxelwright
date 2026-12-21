import bpy, bmesh, math, os, sys, struct, json
from pathlib import Path
from math import pi, sin, cos, sqrt, hypot, atan2, radians, tau
from mathutils import Vector
from mathutils.geometry import delaunay_2d_cdt
import numpy as np
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
ROOT = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
ROOT.mkdir(parents=True, exist_ok=True)
TMP=ROOT/'wheel_work'
TMP.mkdir(exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=bpy.context.scene
scene.render.engine='CYCLES'
prefs=bpy.context.preferences.addons['cycles'].preferences
prefs.compute_device_type='OPTIX'
prefs.refresh_devices()
for dev in prefs.devices:
    dev.use=dev.type=='OPTIX'
    if dev.use: print('GPU',dev.name,flush=True)
assert any(d.use for d in prefs.devices)
scene.cycles.device='GPU'
scene.cycles.samples=48
scene.cycles.use_denoising=True
scene.cycles.denoiser='OPTIX'
scene.unit_settings.system='METRIC'
scene.view_settings.view_transform='AgX'
scene.view_settings.look='AgX - Medium High Contrast'
scene.world=bpy.data.worlds.new('Pearl grey')
scene.world.use_nodes=True
scene.world.node_tree.nodes['Background'].inputs[0].default_value=(.115,.115,.115,1)
bpy.context.preferences.filepaths.save_version=0
def collection(name,parent):
    c=bpy.data.collections.new(name)
    parent.children.link(c)
    return c
wheel=collection('Wheel',scene.collection)
def mat(name,col,m=0,r=.4,grain=None):
    if isinstance(col,(float,int)): col=(col,)*3
    a=bpy.data.materials.new(name); a.use_nodes=True
    a.diffuse_color=(*col,1); a.metallic=m; a.roughness=r
    nt=a.node_tree; ns=nt.nodes; link=nt.links.new; p=ns.get('Principled BSDF')
    p.inputs['Base Color'].default_value=a.diffuse_color
    p.inputs['Metallic'].default_value=m
    p.inputs['Roughness'].default_value=r
    if grain:
        scale,dist,strength=grain
        def node(kind,x,y):
            n=ns.new('ShaderNode'+kind); n.location=(x,y); return n
        tex=node('TexCoord',-1050,-100)
        b=node('Bump',-250,-80)
        b.inputs['Strength'].default_value=strength
        b.inputs['Distance'].default_value=dist*.001
        if scale<0:
            n=node('TexWave',-550,-80)
            n.wave_type='RINGS'; n.rings_direction='Y'
            n.inputs['Scale'].default_value=-scale
            n.inputs['Distortion'].default_value=.08
        else:
            n=node('TexNoise',-550,-80)
            n.inputs['Scale'].default_value=scale
            n.inputs['Detail'].default_value=1.6
            # Pigment and aggregate variation is strongest on the rubber.
            ramp=node('ValToRGB',-290,285)
            ramp.color_ramp.elements[0].position=.26
            ramp.color_ramp.elements[1].position=.74
            var=.48 if dist>.1 else .073
            for el,k in zip(ramp.color_ramp.elements,(-var,var)):
                el.color=(*(v*(1+k) for v in col),1)
            link(n.outputs[0],ramp.inputs[0]);link(ramp.outputs[0],p.inputs['Base Color'])
        link(tex.outputs['Object'],n.inputs['Vector'])
        link(n.outputs[0],b.inputs['Height']);link(b.outputs[0],p.inputs['Normal'])
    return a
silver=mat('Argent • satin pearl',(.565,.571,.59),.74,.335,(1110,.043,.42))
silver.node_tree.nodes['Principled BSDF'].inputs['Coat Weight'].default_value=.21
edge=mat('Turned rim',.74,.8,.245)
barrel=mat('Smoked aluminium',.165,.72,.41)
black=mat('Onyx',.006,.22,.205)
shadow=mat('Black oxide',.024,.63,.38)
bright=mat('Nickel steel',.44,.92,.28)
titanium=mat('Titanium',(.23,.226,.214),.87,.34)
rotor=mat('Honed iron',(.335,.327,.312),.84,.385,(-492,.037,.44))
cast=mat('Graphite • cast',(.064,.066,.071),.56,.395,(1010,.21,.67))
rubber=mat('Vulcanized shoulder',(.010,.010,.011),.015,.58,(1120,.18,.54))
land=mat('Soft compound',(.012,.012,.013),.0,.59,(1060,.19,.55))
wall=mat('Pebbled flank',(.012,.012,.013),.0,.61,(920,.32,.76))
groove=mat('Groove beds',.006,.0,.72)
for a in (rubber,land,wall,groove): a.node_tree.nodes['Principled BSDF'].inputs['Specular IOR Level'].default_value=.23
def rotor_finish():
    # Fine, non-repeating circular machining marks, also embedded in glTF.
    size=1536
    grid=(np.arange(size)+.5-size/2)*(340/size)
    rr=np.hypot(grid[None,:],grid[:,None])
    rng=np.random.default_rng(43)
    tint=np.interp(rr,np.arange(2001)*.13,rng.normal(0,.062,2001))
    tint+=np.interp(rr,np.arange(401)*.7,rng.normal(0,.035,401))
    tint+=.023*np.cos(rr*6.2)+.031*np.cos(rr*3.25)
    tint-=.115*np.exp(-((rr-119)/2.6)**2)+.072*np.exp(-((rr-166)/1.25)**2)
    arr=np.ones((size,size,4),dtype=np.float32)
    for idx,c in enumerate([.611,.604,.594]):arr[:,:,idx]=c+tint
    tex=bpy.data.images.new('Spun iron',width=size,height=size,alpha=False)
    tex.pixels.foreach_set(arr.ravel());tex.update()
    tex.filepath_raw=str(TMP/'wear.png');tex.file_format='PNG';tex.save();tex.pack()
    nt=rotor.node_tree; t=nt.nodes.new('ShaderNodeTexImage');t.image=tex;t.location=(-430,380)
    nt.links.new(t.outputs[0],nt.nodes['Principled BSDF'].inputs['Base Color'])
rotor_finish()
def badge_mat():
    a=mat('Toro • cloisonné',.1,.16,.355);a.node_tree.nodes['Principled BSDF'].inputs['Specular IOR Level'].default_value=.155
    src=bpy.data.images.load(str(Path(__file__).resolve().parents[3] / 'engine/page/brands/toro-badge.webp'))
    w,h=src.size
    pix=np.array(src.pixels[:],dtype=np.float32).reshape((-1,4))
    pix[:,:3]=pix[:,:3]*pix[:,3:]+.065*(1-pix[:,3:]);pix[:,3]=1
    tex=bpy.data.images.new('Toro • medallion',width=w,height=h,alpha=False)
    tex.pixels.foreach_set(pix.ravel());tex.update()
    tex.filepath_raw=str(TMP/'medallion.png');tex.file_format='PNG';tex.save();tex.pack()
    bpy.data.images.remove(src)
    nt=a.node_tree; t=nt.nodes.new('ShaderNodeTexImage');t.image=tex;t.location=(-400,320)
    t.extension='EXTEND'
    nt.links.new(t.outputs[0],nt.nodes['Principled BSDF'].inputs['Base Color'])
    return a
enamel=badge_mat()
def parent(name,c,par=None):
    ob=bpy.data.objects.new(name,None);c.objects.link(ob);ob.parent=par
    ob.empty_display_type='PLAIN_AXES';ob.empty_display_size=.035
    return ob
def pt(a,r):return (sin(a)*r,cos(a)*r)
def turn(a,x,z):return (cos(a)*x+sin(a)*z,-sin(a)*x+cos(a)*z)
def circle(r,n,x=0,z=0,phi=0):
    return [(x+r*sin(tau*i/n+phi),z+r*cos(tau*i/n+phi)) for i in range(n)]
def xyz(xz,y):return (xz[0],y,xz[1])
def path(xzs,y):return [xyz(v,y(*v) if callable(y) else y) for v in xzs]
class Mesh:
    def __init__(self):
        self.v=[];self.f=[];self.mi=[];self.mats=[];self.norm={}
    def verts(self,vs):
        i=len(self.v);self.v.extend(vs);return list(range(i,len(self.v)))
    def faces(self,fs,ma):
        if ma not in self.mats:self.mats.append(ma)
        n=len(self.f); self.f.extend(fs);self.mi.extend([self.mats.index(ma)]*(len(self.f)-n))
    def bridge(self,a,b,m,closed=True):
        assert len(a)==len(b)
        self.faces([(a[i-1],a[i],b[i],b[i-1]) for i in range(0 if closed else 1,len(a))],m)
    def loft(self,rows,ma,cap=False,loop=False):
        rings=[self.verts(row) for row in rows]
        for i in range(0 if loop else 1,len(rings)):
            self.bridge(rings[i-1],rings[i],ma[i-1] if type(ma)==list else ma)
        if cap:
            self.faces([rings[0],rings[-1]],ma if type(ma)!=list else ma[-1])
        return rings
    def spin(self,profile,ma,n=128,x=0,z=0,cap=False,phi=0):
        return self.loft([path(circle(r,n,x,z,phi),y) for r,y in profile],ma,cap,not cap)
    def obj(self,name,smooth=True,bevel=0,par=None,angle=43):
        name=tag+' • '+name
        data=bpy.data.meshes.new(name)
        data.from_pydata([(x*.001,y*.001,z*.001) for x,y,z in self.v],[],self.f)
        data.update()
        for m in self.mats:data.materials.append(m)
        data.polygons.foreach_set('material_index',self.mi)
        bm=bmesh.new();bm.from_mesh(data)
        bmesh.ops.recalc_face_normals(bm,faces=list(bm.faces))
        for f in bm.faces:f.smooth=smooth
        for e in bm.edges:
            if e.calc_face_angle(0)>radians(angle):e.smooth=False
        if any(not e.is_manifold for e in bm.edges):print('boundary!',name,sum(not e.is_manifold for e in bm.edges))
        bm.to_mesh(data);bm.free();data.update()
        if self.norm:data.normals_split_custom_set_from_vertices([self.norm.get(i,(0,0,0)) for i in range(len(data.vertices))])
        ob=bpy.data.objects.new(name,data)
        coll.objects.link(ob);ob.parent=par or spin
        if bevel:
            mod=ob.modifiers.new('Dressed edge','BEVEL');mod.width=bevel*.001;mod.segments=4;mod.harden_normals=True
            mod.angle_limit=.25;mod.use_clamp_overlap=False
            wn=ob.modifiers.new('Face normals','WEIGHTED_NORMAL');wn.keep_sharp=True
        return ob
def plate(mesh,rings,matr,extras=()):
    # Constrain every boundary and retain just the area of the plate outside its openings.
    ids=sum(rings,[])+list(extras)
    loops=[];offset=0
    for b in rings:
        loops.append(list(range(offset,offset+len(b))));offset+=len(b)
    vs=[Vector((mesh.v[i][0],mesh.v[i][2])) for i in ids]
    def ccw(loop):
        signed=sum(vs[loop[i-1]].x*vs[q].y-vs[q].x*vs[loop[i-1]].y for i,q in enumerate(loop))
        return loop if signed>0 else loop[::-1]
    v,e,faces,orig,_,tags=delaunay_2d_cdt(vs,[],[ccw(b) for b in loops],1,1e-5)
    assert all(len(a)==1 for a in orig)
    idx=[ids[a[0]] for a in orig]

    mesh.faces([tuple(idx[i] for i in face) for face,t in zip(faces,tags) if t==[0]],matr)
def bez(a,b,c,d,n):
    return [tuple((1-u)**3*j+3*u*(1-u)**2*k+3*u*u*(1-u)*l+u**3*m for j,k,l,m in zip(a,b,c,d)) for u in (i/n for i in range(n))]
def recess():
    half=bez((0,158),(5,158),(9,162),(13,168),10)+bez((13,168),(24,183),(39,196),(46,202),18)+bez((46,202),(52,208),(50,215),(42,216.6),12)+bez((42,216.6),(28,219.5),(16,221),(0,221),15)+[(0,221)]
    return half+[(-x,z) for x,z in half[-2:0:-1]]
def wheelmetal():
    b=Mesh()
    # The spoke tops merge into a shallow, continuous dished surface.
    def depth(r):
        u=(r/228)
        return F-13.3+15.9*(1-cos(pi*u))*.5-6.8*u**6
    def h(x,z):return depth(hypot(x,z))
    back=F-49
    n=384
    lp=[(228,depth(228)),(230,F-4.33),(232,F-3.7),(234,F-2.15),(235.5,F-.58),(236.6,F+.43),(238,F+1.05),(239.4,F+1.06),(240.6,F+.61),(241.6,F-.52),(242,F-2.15),(241.85,F-4.6),(241,F-6.6),(239,F-8),(230,F-9),(226,back)]
    outline=b.loft([path(circle(r,n),y) for r,y in lp],[silver]*5+[edge]*8+[barrel]*2)
    top=[outline[0]];bottom=[outline[-1]]
    # Pilot recess and the five tapered stud counterbores
    cap=b.loft([path(circle(r,160),y) for r,y in [(43,depth(43)),(42.45,depth(43)-.06),(41.88,depth(43)-.45),(41.6,F-14.5),(41.6,F-19),(36,F-20),(35,F-21),(35,back)]],[silver,edge,edge,shadow,shadow,shadow,barrel])
    top.append(cap[0]);bottom.append(cap[-1])
    fast=Mesh()
    for j in range(5):
        a=j*tau/5;x,z=pt(a,64)
        bolt=[(18.3,0),(17.86,-.03),(17.28,-.33),(16.88,-.97),(16.8,-1.8),(16.3,-12),(15.1,-15),(12,-16),(8,-18),(8,0)]
        bore=b.loft([[(u,back if i==9 else (h(u,v) if i<5 else F-9)+delta,v) for u,v in circle(r,80,x,z)] for i,(r,delta) in enumerate(bolt)],[silver,edge,edge,barrel,shadow,shadow,shadow,titanium,shadow])
        top.append(bore[0]); bottom.append(bore[-1])
        y=F-12
        fast.spin([(7,back-12),(7,y-16),(11,y-13),(11.5,y-12),(11.5,y-10),(10.5,y-9),(6,y-9),(6,back-12)],titanium,48,x,z)
        fast.spin([(9.5,y-10),(10.4,y-9),(10.4,y-2),(9.25,y-1),(8,y-.8)],bright,6,x,z,True,a+.1)
        fast.spin([(8.18,y-1.15),(8.18,y-.45),(7.94,y+.03),(7.66,y+.24),(7.25,y+.25),(7.08,y+.08),(6.67,y+.05)],bright,64,x,z,True)
        # Radiused ventilation port, with a long rolled flare into the barrel
        cx,cz=pt(a+pi/5,150)
        vent=[(74,0),(72,0),(70.2,-.18),(68.3,-.71),(66.5,-1.62),(64.9,-2.97),(63.4,-4.81),(62.1,-7.2),(61.1,-10.3),(60.25,-14.2),(59.65,-19),(59.18,-25),(59,-32),(59.08,-39),(59.4,-44),(60,-47),(61,-48.4),(62.5,-49)]
        ventrows=[]
        for r,d in vent:
            row=[]
            for u,v in circle(r,144,cx,cz):
                k=min(1,max(0,(-d-12)/24));k=k*k*(3-2*k)
                row.append((u,(1-k)*h(u,v)+k*F+d,v))
            ventrows.append(row)
        rr=b.loft(ventrows,[silver]*14+[barrel]*3)
        top.append(rr[0]);bottom.append(rr[-1])
        # Soft triangular scallops in the five lands
        outlines=recess()
        profile=[(1,0),(.983,-.05),(.964,-.31),(.946,-.84),(.92,-1.79),(.876,-3.75),(.81,-6.2),(.73,-8.35),(.645,-9.94),(.555,-11.05),(.45,-11.83),(.33,-12.43),(.20,-12.81),(.10,-12.95),(.04,-12.99)]
        rows=[]
        for scale,dy in profile:
            row=[]
            for u,v in outlines:
                i,k=turn(a,u*scale,198+(v-198)*scale)
                row.append((i,h(i,k)+dy,k))
            rows.append(row)
        rr=b.loft(rows,silver);top.append(rr[0]);b.faces([rr[-1]],silver)
    # Sample the face away from machined edges.
    extra=[]
    for r in range(46,227,3):
        for x,z in circle(r,round(tau*r/3),phi=r*.1):
            t=abs((atan2(x,z)+pi/5)%(tau/5)-pi/5)
            if hypot(r*sin(t),r*cos(t)-64)<20:continue
            if hypot(r*sin(pi/5-t),r*cos(pi/5-t)-150)<75.8:continue
            if r>155 and r<224 and r*sin(t)<min(53,(r*cos(t)-154)*.84+9):continue
            extra.append((x,h(x,z),z))
    extras=b.verts(extra)
    plate(b,top,silver,extras);plate(b,bottom,barrel)
    for i in sum(top,[])+extras:
        x,y,z=b.v[i];r=hypot(x,z);d=(depth(r+.01)-depth(r-.01))/.02
        b.norm[i]=Vector((-d*x/r,1,-d*z/r)).normalized()
    b.obj('Forged five aperture face')
    fast.obj('Shouldered wheel bolts',angle=34)
    b=Mesh()
    b.spin([(217,F-47),(217,F-61),(216,F-65),(211,F-73),(210,F-77),(210,F-97),(212,F-101),(219,F-110),(220,F-114),(220,-F+9),(221,-F+5),(224,-F+2),(235,-F),(240,-F),(242,-F+2),(242,-F+6),(239,-F+8),(228.6,-F+10),(228.6,F-36),(227,F-45)],barrel,256)
    b.spin([(232,-F+2),(232,-F),(234,-F-1),(240,-F-1),(241.7,-F+.3),(242,-F+2)],silver,256)
    b.spin([(78,back+1),(78,back-3),(75,back-9),(73,back-11),(35,back-11),(35,back+1)],barrel,160)
    b.obj('Drop centre barrel • 18 inch')
    # Short service valve tucked into the lower rim lip.
    b=Mesh()
    b.spin([(4.4,F-5),(4.4,F-3.2),(4,F-2.6),(3.2,F-2.2),(2.8,F+2.6),(2.8,F+3.45)],shadow,44,0,-230,True)
    b.spin([(2.92,F+1.2),(3.12,F+1.6),(3.12,F+5.6),(2.88,F+6),(2.44,F+6.2)],titanium,16,0,-230,True)
    b.obj('Valve stem')
    b=Mesh(); y=depth(43)
    b.spin([(39,y-9),(41.1,y-6),(41.1,y-.6),(40.9,y+.1),(40.5,y+.46),(40,y+.6),(39.55,y+.6),(39.3,y-1),(39,y-1)],black,192)
    b.spin([(41.09,y-1),(41.16,y-.24),(41,y+.1),(40.68,y+.38),(40.45,y+.45),(40.5,y-.8)],edge,192)
    b.obj('Cap • rolled ferrule')
    b=Mesh()
    b.spin([(39.7,y-5)]+[(r,y+.55+1.25*(1-(r/39.7)**2)) for r in [39.7,39,37,34,30,25,20,15,10,5,1]],enamel,160,cap=True)
    ob=b.obj('Cap • Toro')
    uv=ob.data.uv_layers.new(name='Medallion')
    for l in ob.data.loops:
        x,_,z=ob.data.vertices[l.vertex_index].co
        uv.data[l.index].uv=(.5-x/.077,.5+z/.077)
def tyre():
    # Molded carcass, proud beads and fine raised lines on both flanks
    b=Mesh()
    shoulder=R-23
    def sy(r):
        t=(r-240)/(shoulder-240)
        return H-5.2*(2*t-1)**2
    for side in (-1,1):
        rows=[]
        profile=[(228.6,H-23),(232,H-19),(238,H-15),(241,H-12.5),(242.4,H-10.6),(243,H-8.6),(243.75,H-6.4),(244.5,H-5.0),(246,H-4.4)]
        for r in range(247,shoulder+1):
            profile.append((r,sy(r)))
        profile += [(shoulder,H-9),(shoulder-5,H-13),(259,H-15),(247,H-19),(232,H-26)]
        mats=[wall if 254<r<shoulder-7 else rubber for r,y in profile]
        b.spin([(r,side*y) for r,y in profile],mats,320)
        for r,w,q in [(250,1,.64),(253,.52,.45),(255,.43,.32),(shoulder-8,.53,.45),(shoulder-6.4,.75,.5),(shoulder-3.6,1.25,.87),(shoulder-1,.36,.33)]:
            b.spin([(r+w*cos(a),side*(sy(r+w*cos(a))-.1+q*sin(a))) for a in [0,.6,1.1,pi/2,2,2.6,pi,4.7]],rubber,320)
    b.spin([(R-14,H-17),(R-32,H-8),(R-37,H-14),(R-21,H-19),(R-16,0),(R-21,-H+19),(R-37,-H+14),(R-32,-H+8),(R-14,-H+17)],groove,240)
    b.obj('Bead and molded sidewalls')
    # Connected tread with curved swept cuts, twin rain channels and interrupted mold lines.
    b=Mesh()
    count=44;pitch=tau/count
    cx=H-31
    def crown(y):return R-2.85*(y/cx)**2
    contours=[]
    def section(y,r,sweep,cut,gwidth,ma=land):
        contours.append((y,r,sweep,cut,gwidth,ma))
    section(0,R,0,0,0)
    section(3.7,R-.025,0,0,0)
    for y,d,mt in [(4.1,.12,land),(4.55,.65,rubber),(5.45,6.75,groove),(5.9,7.35,groove),(6.6,7.6,groove),(10.3,7.6,groove),(10.9,7.35,groove),(11.4,6.6,groove),(12.3,.84,rubber),(12.72,.26,land),(13.2,.04,land)]:
        section(y,R-d,0,0,0,mt)
    def add(y,d=0,mt=land):
        u=(y-13.45)/(cx-13.45)
        offset=(cx-13.45)*(1.35*u-.56*u*u-.065*u**4)
        section(y,crown(y)-d,offset,7.4,3.95+1.2*u,mt)
    # bring the start of each cut down into the channel floor
    contours=contours[:-3]
    contours[-1]=(11.4,R-7.42,0,0,3.95,groove)
    for y,d,mt in [(12.3,.87,rubber),(12.72,.26,land),(13.45,0,land)]:add(y,d,mt)
    ys=[13.45+(cx-13.45)*i/18 for i in range(1,19)]
    for frac in [.32,.66,.925]:
        y=13.45+frac*(cx-13.45)
        ys=[p for p in ys if abs(p-y)>1.8]
        ys.extend([y-.43,y-.22,y+.03,y+.22,y+.43])
    for y in sorted(ys):
        dl=min(abs(y-(13.45+u*(cx-13.45))) for u in [.32,.66,.925])
        add(y,.46 if dl<.1 else (.12 if dl<.26 else 0),rubber if dl<.3 else land)
    for i in range(1,21):
        v=i/20
        y=cx+25.8*sin(v*pi/2)
        r=R-2.85-20.15*(1-cos(v*pi/2))-.72*sin(v*pi)
        cut=7.4-1.8*v
        if v>.85:cut*=max(0,(1-v)/.15)
        section(y,r,(cx-13.45)*.725-25*v**2.08,cut,5.15-v*.99,land if v<.85 else rubber)
    section(H-9,shoulder-.5,contours[-1][2],0,3,rubber)
    section(H-14,R-17,contours[-1][2],0,3,groove)
    section(H-15,R-13,0,0,3,groove)
    section(0,R-12,0,0,3,groove)
    def contourrow(j):
        y,r,ofs,depth,g,m=contours[j];g=max(3.95,g)
        a,b1=contours[max(j-1,0)],contours[min(j+1,len(contours)-1)]
        slope=atan2(a[1]-b1[1],b1[0]-a[0]) if y>=cx and j<len(contours)-4 else 0
        row=[];mats=[]
        for k in range(count):
            seq=[(0,1),(g*.51,1),(g*.65,.955),(g*.73,.82),(g*.91,.13),(g*.96,.045),(g+.56,.005),(g+1.22,0)]
            seq+=[(g+1.22+(pitch*R-2*g-2.44)*i/6,0) for i in range(1,6)]
            seq+=[(pitch*R-s,t) for s,t in seq[1:8][::-1]]
            for l,(s,frac) in enumerate(seq):
                d=frac*depth
                row.append(xyz(pt(pitch*k+(ofs+s)/R,r-d*cos(slope)),y-d*sin(slope)))
                mats.append(groove if depth>0 and (l<=4 or l>=17) else m)
        return row,mats
    rows=[contourrow(j) for j in range(len(contours))]
    start=b.verts(rows[0][0]);end=b.verts(rows[-1][0])
    for side in (-1,1):
        above=start
        for j,(row,mats) in enumerate(rows[1:],1):
            below=b.verts([(x,side*y,z) for x,y,z in row]) if j<len(rows)-1 else end
            m0=rows[j-1][1]
            for mt in set(m0):
                b.faces([(above[k-1],above[k],below[k],below[k-1]) for k,m in enumerate(m0) if m==mt],mt)
            above=below
    b.obj('Directional tread • '+str(int(H*2))+' section',angle=39)
def brakes():
    # Two drilled friction rings, separated by curved ventilation vanes.
    y=F-90
    b=Mesh()
    for h0 in (y,y-23):
        lo=[];hi=[]
        for r,d in [(168,-1),(117,1)]:
            rows=b.loft([path(circle(rad,320),h0+t) for rad,t in [(r+.65*d,0),(r+.16*d,-.12),(r,-.49),(r,-7.5),(r+.16*d,-7.88),(r+.65*d,-8)]],[rotor,rotor,titanium,titanium,rotor])
            hi.append(rows[0]);lo.append(rows[-1])
        for k in range(32):
            for i,rad in enumerate((126,141.5,157)):
                x,z=pt(tau*k/32+i*.047,rad)
                rows=b.loft([path(circle(r,20,x,z),h0+t) for r,t in [(3.31,0),(3.01,-.12),(2.67,-.54),(2.67,-7.53),(3.16,-8)]],[titanium,titanium,shadow,shadow])
                hi.append(rows[0]);lo.append(rows[-1])
        plate(b,hi,rotor);plate(b,lo,rotor)
        for i in sum(hi,[]):b.norm[i]=(0,1,0)
        for i in sum(lo,[]):b.norm[i]=(0,-1,0)
    ob=b.obj('Cross drilled rotors')
    uv=ob.data.uv_layers.new(name='Radial wear')
    for l in ob.data.loops:
        x,_,z=ob.data.vertices[l.vertex_index].co
        uv.data[l.index].uv=(.5+x/.34,.5+z/.34)
    b=Mesh()
    # Stamped heat shield with a returned outer edge on the inboard side.
    profile=[(81,y-44),(101,y-44),(111,y-42),(161,y-42),(168,y-40),(171,y-37),(172,y-35),(173,y-35),(173,y-37),(170,y-41),(163,y-44),(111,y-44),(101,y-46),(81,y-46)]
    b.loft([[xyz(pt(radians(-35+250*i/170),r),u) for r,u in profile] for i in range(171)],shadow,True)
    b.obj('Rotor heat shield',par=cal)
    b=Mesh()
    for k in range(48):
        a=tau*k/48
        vs=[pt(a+.065*v*v+off,119+47*v) for off,values in [(-.012,range(8)),(.012,range(7,-1,-1))] for v in [i/7 for i in values]]
        b.loft([path(vs,t) for t in (y-23.1,y-7.9)],titanium,True)
    b.obj('Cooling vanes',bevel=.32)
    b=Mesh()
    b.spin([(35,F-60),(76,F-60),(80,F-62),(82,F-64),(84,F-76),(91,y-2),(109,y-2),(110,y-4),(110,y-11),(90,y-13),(74,y-8),(72,F-72),(35,F-72)],shadow,192)
    b.spin([(108,y-4),(118,y-4),(118,y-9),(108,y-9)],titanium,192)
    b.spin([(34,F-60),(35,F-61),(35,y-39),(33,y-42),(28,y-42),(28,F-60)],cast,128)
    for i in range(14):
        a=tau*(i+.16)/14
        x,z=pt(a,109)
        p=[turn(a,u,v) for u,v in [(-6,98),(6,98),(6,121),(-6,121)]]
        b.loft([path(p,y-4),path(p,y+.94)],titanium,True)
        b.spin([(5,y+.84),(5,y+1.8),(4.6,y+2.1),(2,y+2.1),(2,y+.84)],bright,32,x,z)
        b.spin([(3.9,y+2),(3.9,y+3.45),(3.4,y+3.85),(1.8,y+3.85),(1.8,y+1.5)],titanium,6,x,z,phi=a)
    b.obj('Floating bell and retainers')
    caliper(y)
def caliper(y):
    # Fixed caliper. Local horizontal distances run towards the trailing edge.
    def body(name,p,y1,y2,ma,bv):
        b=Mesh()
        b.loft([path([(-x,z) for x,z in p],u) for u in (y1,y2)],ma,True)
        b.obj(name,False,bv,cal)
    p=[(102,94),(113,112),(124,113),(143,96),(157,73),(171,45),(176,16),(176,-34),(166,-63),(146,-97),(129,-112),(114,-110),(103,-94),(100,-70),(106,-49),(108,0),(100,65)]
    body('Caliper • outboard casting',p,y+7,y+29,cast,4.1)
    body('Caliper • inboard casting',p,y-35,y-67,cast,4.1)
    for sign in (1,-1):
        # Bridge must pass clear of the friction tracks.
        outline=[(149,sign*89),(156,sign*91),(167,sign*70),(180,sign*35),(181,sign*18),(172,sign*18),(164,sign*53)]
        body('Caliper bridge',outline,y-49,y+20,cast,2.6)
    p=[(108,93),(116,100),(129,98),(142,79),(152,50),(160,12),(160,-30),(150,-65),(137,-94),(122,-101),(112,-91),(111,-76),(117,-52),(117,35),(109,64)]
    body('Caliper • piston cover',p,y+26,y+34,cast,3.5)
    p=[(111,78),(116,85),(130,83),(141,66),(152,38),(155,-36),(149,-60),(140,-72),(123,-72),(117,-65),(119,-44),(121,-12),(119,28)]
    body('Caliper • raised face',p,y+31,y+38,cast,3.3)
    b=Mesh()
    for x,z in [(112,64),(112,-65),(131,-85),(127,92),(162,31),(163,-31)]:
        t=y+(34 if x<155 else 29)
        b.spin([(8,t-8),(8,t-1),(7.5,t),(6,t),(6,t-8)],cast,40,-x,z)
        b.spin([(6,t-8),(6,t-.8),(4.8,t-.8),(4.8,t-8)],shadow,40,-x,z)
        b.spin([(5,t-8),(5,t),(4.3,t+.8),(2.5,t+.8),(2.5,t-2)],titanium,32,-x,z,True)
        b.spin([(2.15,t+1),(2.15,t-.5)],shadow,6,-x,z,True)
    b.obj('Caliper • socket screws',par=cal)
    b=Mesh()
    for t in [y+19,y-48]:
        for n,profile,ma in [(6,[(9,104),(9,114),(8,115)],shadow),(6,[(6,115),(6,120)],bright),(32,[(3,120),(3,124),(2.1,125),(2.1,127),(3,127.4),(3,129.5),(2.6,130),(1.35,130),(1.35,128)],bright)]:
            b.loft([[(-118+r*sin(tau*i/n),t+r*cos(tau*i/n),z) for i in range(n)] for r,z in profile],ma,True)
    b.obj('Bleed fittings',par=cal,angle=32)
    for a,c in [(y+.36,y+9),(y-31.36,y-40)]:
        p=[(x,-z) for x,z in [pt(radians(t),r) for r,ts in [(165,range(59,122,3)),(122,range(119,58,-3))] for t in ts]]
        body('Friction lining',p,a,c,shadow,.65)
parts=[]
for tag,R,H in [('Front',311,117.5),('Rear',329,167.5)]:
    F=H-10
    coll=collection('Wheel_'+tag,wheel)
    root=parent('Wheel_'+tag,coll)
    spin=parent(tag+' • Rotating assembly',coll,root)
    cal=parent(tag+' • Brake caliper',coll,root)
    parts.append((coll,root))
    wheelmetal()
    print('Face done',tag,flush=True)
    tyre()
    brakes()
    print('Assembly done',tag,flush=True)
bpy.context.view_layer.update()
def deliver():
    # Export portable PBR constants where Cycles uses procedural microstructure.
    changed=[]
    for m in bpy.data.materials:
        if not m.use_nodes:continue
        nt=m.node_tree;p=nt.nodes.get('Principled BSDF')
        for socket in ('Base Color','Normal'):
            for link in list(p.inputs[socket].links):
                if link.from_node.type=='TEX_IMAGE':continue
                changed.append((nt,link.from_socket,link.to_socket));nt.links.remove(link)
    glb=ROOT/'wheel_unit.glb'
    bpy.ops.export_scene.gltf(filepath=str(glb),export_format='GLB',export_apply=True,export_animations=False,export_cameras=False,export_lights=False,export_yup=True)
    for nt,src,dst in changed:nt.links.new(src,dst)
    # Use independent scenes to keep both wheel centres at zero in viewers.
    buf=glb.read_bytes();size=struct.unpack_from('<I',buf,12)[0]
    doc=json.loads(buf[20:20+size]);tail=buf[20+size:]
    scenes=[]
    for c,root in parts:
        k=next(i for i,s in enumerate(doc['nodes']) if s.get('name')==root.name)
        assert k in doc['scenes'][0]['nodes']
        doc['nodes'].append({'name':'Wheel','children':[k]})
        scenes.append(dict(name=c.name,nodes=[len(doc['nodes'])-1]))
    doc.update(scenes=scenes,scene=0)
    js=json.dumps(doc,separators=(',',':'),ensure_ascii=False).encode()
    js+=b' '*(-len(js)%4)
    glb.write_bytes(struct.pack('<4sIII4s',b'glTF',2,20+len(js)+len(tail),len(js),b'JSON')+js+tail)
    front=scene.view_layers[0];front.name='Front • 235'
    rear=scene.view_layers.new(name='Rear • 335')
    front.layer_collection.children['Wheel'].children['Wheel_Rear'].exclude=True
    rear.layer_collection.children['Wheel'].children['Wheel_Front'].exclude=True
    for sc in bpy.data.screens:
        for a in sc.areas:
            if a.type!='VIEW_3D':continue
            space=a.spaces.active
            space.clip_start=.001;space.clip_end=100
            space.overlay.show_overlays=False
            sp=space.region_3d
            sp.view_distance=1.17;sp.view_location=(0,0,0);sp.view_perspective='ORTHO'
            sp.view_rotation=Vector((-.49,1,.125)).to_track_quat('Z','Y')
            space.shading.color_type='MATERIAL'
    bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT/'wheel_unit.blend'),compress=True)
deliver()
