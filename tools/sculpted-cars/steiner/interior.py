"""Steiner 990 Turbo • tailored 2+2 interior and assembly
Blender 4.2 LTS -b -t 2 --python-exit-code 1 -P interior.py -- OUTPUT
Uses the panel maths and Python environment of the adjoining exterior.py.
"""
import bpy, sys, math, time, os
from pathlib import Path
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
ROOT = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
ROOT.mkdir(parents=True, exist_ok=True)
sys.path.insert(0,str(Path(__file__).resolve().parent))
import exterior as E
from exterior import (np, arr, A, unit, parts, dot, vlen, spline, seg, seq, blend, bell, smooth, clamp, path, through,
    resample, rounded, oval, ccw, inset, at, off, rings, grid, panel, tube, bundles, obj, faces_grid, sh, Polygon,
    LineString, box, log, sin, cos, exp, pi, tau, normal, PchipInterpolator, sgpow, sqrt, bez)
from mathutils import Vector
from PIL import Image,ImageDraw
from scipy.ndimage import gaussian_filter,map_coordinates
work=ROOT/'cabin_work'
work.mkdir(exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc=bpy.context.scene
sc.unit_settings.system='METRIC'
sc.render.engine='CYCLES'
sc.cycles.device='GPU'
gpu=bpy.context.preferences.addons['cycles'].preferences
gpu.compute_device_type='OPTIX'
gpu.refresh_devices()
for device in gpu.devices:
    device.use=device.type=='OPTIX'
    if device.use:log(device.name,device.type)
sc.cycles.samples=96
sc.cycles.max_bounces=9
sc.cycles.transparent_max_bounces=16
sc.cycles.use_denoising=True
sc.cycles.denoising_use_gpu=True
sc.render.resolution_percentage=100
sc.render.resolution_x=1920
sc.render.resolution_y=1080
sc.view_settings.view_transform='AgX'
sc.view_settings.look='AgX - Medium High Contrast'
sc.world=bpy.data.worlds.new('Daylight')
sc.world.use_nodes=True
bg=sc.world.node_tree.nodes['Background']
bg.inputs[0].default_value=(.22,.22,.22,1)
bpy.context.preferences.filepaths.save_version=0
interior=bpy.data.collections.new('Interior')
sc.collection.children.link(interior)
def group(name):
    c=bpy.data.collections.new(name)
    interior.children.link(c)
    E.ext=c
    log(name)
def shader(m):return m.node_tree.nodes['Principled BSDF']
def mat(n,c,r=.38,k=0,coat=0,grain=0,emit=0,spec=.42):
    if np.isscalar(c):c=(c,c*1.015,c*1.06)
    return E.mat('Cabin | '+n,c,k,r,coat,(*c,emit) if emit else None,spec=spec,grain=grain)
def texture(m,file,emission=False,relief=0):
    im=bpy.data.images.load(str(file),check_existing=True)
    im.pack()
    nt=m.node_tree
    tex=nt.nodes.new('ShaderNodeTexImage')
    tex.location=(-680,270);tex.image=im
    b=shader(m)
    nt.links.new(tex.outputs[0],b.inputs['Base Color'])
    if emission:nt.links.new(tex.outputs[0],b.inputs['Emission Color'])
    if relief:
        bump=nt.nodes.new('ShaderNodeBump');bump.location=(-290,-100)
        bump.inputs['Distance'].default_value=relief
        bump.inputs['Strength'].default_value=.55
        nt.links.new(tex.outputs[0],bump.inputs['Height'])
        nt.links.new(bump.outputs[0],b.inputs['Normal'])
    return m
height_tiles={}
def finishes():
    # Seamless repeat in real units. Perforations are on a staggered grid.
    y,x=np.mgrid[:768,:768]/768
    rnd=np.random.default_rng(90)
    for name,count,rad,value in [('ventilated',18,.16,51),('grip',23,.175,42),('mesh',52,.345,89),('twill',104,.22,49)]:
        u=x*count;v=y*count
        d=np.minimum(np.hypot(u%1-.5,v%1-.5),np.hypot((u+.5)%1-.5,(v+.5)%1-.5))
        grain=rnd.normal(size=x.shape)
        g=gaussian_filter(grain,1.2,mode='wrap')
        if name=='twill':z=value+7*cos(u*2*pi)+4*sin((u+v)*4*pi)+3*grain
        else:z=6+(value-6+14*g+grain*2+bell(d,rad+.047,.028)*12)*smooth(rad-.04,rad+.022,d)
        height_tiles[name]=z
        Image.fromarray(np.clip(z,0,255).astype(np.uint8)).convert('RGB').save(work/(name+'.png'))
finishes()
leather=mat('Black nappa',.015,.415,grain=1530)
bolster=mat('Soft graphite hide',.022,.422,grain=1580)
pitch=mat('Shadow grain',.009,.53,grain=1180)
rubber=mat('Soft touch',.009,.49)
coal=mat('Black satin',.012,.32,.18)
black=mat('Undercuts',.002,.68,spec=.15)
piano=mat('Piano lacquer',.004,.175,.3,.32)
steel=mat('Brushed alloy',(.43,.422,.41),.30,.82,grain=4100)
chrome=mat('Turned edge',(.74,.72,.68),.2,.91)
pewter=mat('Black chrome',.104,.24,.8)
nickel=mat('Warm graphite',(.20,.192,.18),.34,.77)
button=mat('Keys',.014,.305,.17,.05)
dial=mat('Instrument faces',.003,.45,spec=.15)
thread=mat('Silver stitching',(.49,.462,.416),.65)
hem=mat('French seam',.008,.51,grain=1710)
wool=mat('Velour',.009,.79,grain=1200,spec=.21)
felt=mat('Anthracite microsuede',.022,.69,grain=1870,spec=.27)
for m in (wool,felt,leather,bolster,pitch):
    b=m.node_tree.nodes.get('Bump')
    b.inputs['Strength'].default_value=.65 if m in (wool,felt) else .56
    b.inputs['Distance'].default_value=.00041 if m in (wool,felt) else .000205
perf=texture(mat('Air cooled leather',.026,.49),work/'ventilated.png',relief=.006)
grip=texture(mat('Thumb grip',.016,.438),work/'grip.png',relief=.009)
speaker=texture(mat('Acoustic mesh',.054,.39,.64),work/'mesh.png',relief=.0028)
belt=texture(mat('Charcoal webbing',.029,.56),work/'twill.png',relief=.002)
red=mat('Belt release',(.49,.026,.017),.34)
white=mat('Ceramic index',(.83,.81,.76),.32,.12,emit=.94)
milk=mat('Etched glyph',.66,.34,.2,emit=.19)
hot=mat('Rev limit',(.98,.141,.032),.33,emit=.72)
X,Y,Z=np.eye(3)
def plane(p,u,v):
    p,u,v=A(p),unit(A(u)),unit(A(v))
    n=unit(np.cross(u,v))
    def f(x,y,d=0.):return p+arr(x,y,d)@np.stack([u,v,n])
    return f
def move(f,x=0,y=0,z=0):return lambda a,b,d=0:f(a+x,b+y,d+z)
def face(p,lean=0):return plane(p,-Y,(lean,0,1))
def top(p,lean=0):return plane(p,-Y,(1,0,lean))
def edge(points,step=.009):
    return A(sh.segmentize(Polygon(points),step).exterior.coords)[:-1]
def fillet(points,r,n=10):
    ps=A(points)
    rr=np.broadcast_to(r,len(ps))
    corners=[]
    for i,(p,w) in enumerate(zip(ps,rr)):
        a,b=ps[i-1]-p,ps[(i+1)%len(ps)]-p
        corners.append(bez([p+unit(a)*w,p,p+unit(b)*w],seq(n)))
    return ccw(np.vstack(corners))
def pad(name,f,p,m,z=0,h=.006,b=.001,s=0,step=None,back=False,tex=None):
    p=ccw(p);b=min(b,h*.96)
    sec=[(0,z-h),(0,z-b),(.076*b,z-.617*b),(.293*b,z-.293*b),(.617*b,z-.076*b),(b,z)]
    if b==0:sec=[(0,z-h),(0,z)]
    q=inset(p,b)
    pts=[f(*parts(inset(p,a)),k) for a,k in sec]
    grid(name+' • roll',pts,dial if tex else m,s,loop=True)
    if back:panel(name+' • reverse',lambda x,y:f(x,y,z-h),Polygon(p),m,s,-1,step=step,norm=False)
    return panel(name,lambda x,y:f(x,y,z),Polygon(q),m,s,step=step,norm=False,uvfun=tex)
def rect(n,f,x,y,w,l,r,m,z=0,h=.006,b=.001,s=0,**kw):
    return pad(n,f,rounded(x,y,w,l,r,9,max(2,int(max(w,l)/.012))),m,z,h,b,s,**kw)
def disk(n,f,x,y,r,m,z=0,h=.004,b=.00065,s=0,**kw):
    return pad(n,f,oval(x,y,r,r,112 if r>.025 else 64),m,z,h,b,s,**kw)
def line(n,f,p,r,m,z=0,s=0,loop=False,nv=10):
    tube(n,f(*parts(p),z),r,m,s,nv,loop)
def rim(n,f,p,section,m,s=0,colors=None):
    p=ccw(p)
    return grid(n,[f(*parts(inset(p,w)),t) for w,t in section],m,s,loop=True,colors=colors)
def trim(n,f,p,z,width,m,s=0):
    w=width
    rim(n,f,p,[(0,z-w*.84),(.05*w,z-.32*w),(.2*w,z-.075*w),(.45*w,z),(.78*w,z-w*.05),(.968*w,z-.19*w),(w,z-.65*w),(w,z-1.31*w)],m,s)
def stitch(n,p,s=0,r=.00037,loop=False,pitch=.0041,mat=thread):
    if loop:p=np.vstack([p,p[0]])
    count=max(2,round(vlen(np.diff(p,axis=0)).sum()/pitch))
    path=resample(p,count*4)
    a,b=path[:-1:4],path[3::4]
    v=unit(b-a)
    aux=np.eye(3)[np.argmin(abs(v),axis=1)]
    u=unit(np.cross(v,aux));w=np.cross(v,u)
    t=seq(6,0,tau,True)
    hoop=(u[:,None]*cos(t)[None,:,None]+w[:,None]*sin(t)[None,:,None])*r
    pts=np.stack([a[:,None]+hoop*.47,(a+.0004*v)[:,None]+hoop,(b-.0004*v)[:,None]+hoop,b[:,None]+hoop*.47],axis=1)
    obj(n,pts,(faces_grid(4,6,True)[None,:,:]+24*np.arange(count)[:,None,None]).reshape(-1,4),mat,s)
def seam(n,f,p,z=0,s=0,loop=False,width=.004):
    p=ccw(p) if loop else p
    line(n+' • welt',f,p,.00108,hem,z-.00065,s,loop)
    for i in (-1,1):
        q=inset(p,i*width) if loop else E.offset_open(p,i*width)
        stitch(n+' • saddle stitch',f(*parts(q),z+.00006),s,loop=loop)
def localmesh(n,f,p,faces,m,s=0,**kw):return obj(n,f(*parts(A(p))),faces,m,s,**kw)
def applique(n,f,coords,m,d,s=0):
    vs=[];fs=[];j=0
    for p in coords:
        vs.extend(p);fs.extend([(j,j+i,j+i+1) for i in range(1,len(p)-1)])
        j+=len(p)
    obj(n,f(*parts(vs),d),fs,m,s,shade=False)
def shield(f):
    icon=bpy.data.images.load(str(Path(__file__).resolve().parents[3]/'engine/page/brands/steiner-icon.webp'))
    relief=np.array(icon.pixels[:],np.float32).reshape((icon.size[1],icon.size[0],4))
    height=gaussian_filter(smooth(.06,.42,relief[:,:,0])*relief[:,:,3],1.35)
    bpy.data.images.remove(icon)
    im=bpy.data.images.load(str(Path(__file__).resolve().parents[3]/'engine/page/brands/steiner-badge.webp'))
    assert im.size[0]==512 and len(im.pixels)>0
    im.filepath_raw=str(work/'steiner.png');im.file_format='PNG';im.save()
    bpy.data.images.remove(im)
    enamel=texture(mat('Steiner enamel',(.58,.4,.21),.295,.29,.1),work/'steiner.png')
    gilt=mat('Crest • polished gold',(.94,.67,.315),.227,.74)
    p=path((256,32),[(336,32),(405,55),(446,75)],[(451,260),(416,391),(256,479)],n=40)
    k=.0436/386
    p=ccw((np.vstack([p,p[-2:0:-1]*[-1,1]+[512,0]])-256)*[k,-k])
    def uv(p):return .5+p/(512*k)
    def shape(u,v):
        x,y=parts(uv(arr(u,v))*256-.5)
        z=map_coordinates(height,[y,x],order=3,mode='nearest')
        return f(u,v,.0202+.00036*z-.00057*((u/.022)**2+(v/.026)**2))
    rim('Horn | cast shield',f,p,[(-.001,.014),(-.001,.0178),(-.00078,.01866),(-.00039,.01924),(.0003,.01948),(.00068,.01937)],gilt)
    panel('Horn | Steiner',shape,Polygon(p),enamel,step=.00036,uvfun=uv)
def wheel():
    group('01 • Sport wheel and column')
    f=face((.221,.362,.755),.315)
    disk('Column | shroud',f,0,-.017,.066,rubber,-.057,.31,.009,back=True)
    disk('Column | joint',f,0,0,.066,black,-.042,.022,.003)
    # The two perforated sectors have fuller palm supports above the spokes.
    for i,(a,b) in enumerate([(-.64,.71),(.71,pi-.71),(pi-.71,pi+.64),(pi+.64,tau-.64)]):
        t=np.linspace(a+.002,b-.002,123)
        h=np.linspace(0,tau,37)
        t,h=np.meshgrid(t,h,indexing='ij')
        swell=bell(sin(t),.31,.135)*.011
        radius=.163+.0186*cos(h)-swell*(.5-.5*cos(h))**2
        points=f(radius*cos(t),radius*sin(t),(.020+swell*.18)*sin(h))
        grid('Rim | '+('perforated palm' if i%2==0 else 'smooth wrap'),points,grip if i%2==0 else leather,rev=True,uvs=arr(t*.163,h*.019)/.078 if i%2==0 else None)
        t=t[:,0];rad=.14455-.011*bell(sin(t),.31,.135)
        stitch('Rim | cross stitch',f(rad*cos(t),rad*sin(t),.004),r=.00039,pitch=.00435)
        h=h[0]
        tube('Rim | joint',f((.163+.01846*cos(h[:-1]))*cos(a),(.163+.01846*cos(h[:-1]))*sin(a),.01992*sin(h[:-1])),.00053,hem,loop=True)
    for a in [pi/2,3*pi/2]:
        h=seq(56,0,tau,True)
        tube('Rim | centre joint',f((.163+.01856*cos(h))*cos(a),(.163+.01856*cos(h))*sin(a),.01996*sin(h)),.00038,hem,loop=True)
    for k in (-1,1):
        def side(p):return ccw(A(p)*[k,1])
        p=side(fillet([(.036,-.026),(.144,-.005),(.141,.045),(.055,.065),(.032,.054)],.012))
        pad('Spoke | cast arm',f,p,coal,-.003,.037,.006,back=True)
        p=side(fillet([(.06,-.015),(.15,0),(.131,.042),(.057,.051)],[.007,.01,.010,.006]))
        pad('Spoke | key recess',f,p,piano,.002,.009,.003)
        trim('Spoke | fine aluminium return',f,p,.007,.0048,steel)
        p=side(fillet([(.082,.005),(.13,.011),(.126,.031),(.078,.031)],.004))
        pad('Spoke | switch bank',f,p,button,.0064,.008,.0018)
        for dx in [-.011,.011]:
            for j in [-1,1]:
                x=.104*k+dx;y=.020+j*.004
                if k>0:
                    line('Keys | arrow',f,oval(x,y,.0017,.0017,3,tilt=pi if dx<0 else 0),.00021,milk,.0067,loop=True)
                elif j==1:
                    line('Keys | page',f,rounded(x,y,.0036,.0029,.0007,4),.00019,milk,.0067,loop=True)
                else:line('Keys | radio',f,oval(x,y,.00141,.00141,18),.00021,milk,.0067,loop=True)
        x=.104*k
        rect('Thumbwheel | cradle',f,x,.019,.016,.018,.003,black,.007,.003,.0007)
        v=seq(58,0,tau,True);w=seq(16,-.006,.006)
        a,b=np.meshgrid(v,w)
        r=.005+.00036*cos(a*24+b*4100)*cos(b*2400)
        grid('Thumbwheel | milled barrel',f(x+b,.019+r*cos(a),.006+r*sin(a)),pewter,loop=True)
        for j in (-1,1):
            rect('Spoke | rocker',f,.09*k,.02+j*.016,.008,.005,.0016,coal,.005,.005,.001)
            line('Spoke | index',f,[(.09*k-.001,.02+j*.016),(.09*k+.001,.02+j*.016)],.00025,milk,.0053)
        paddle=side(fillet([(.106,-.038),(.124,-.031),(.139,.06),(.115,.073),(.107,.049)],[.004,.006,.008,.004,.012]))
        pad('Transmission | paddle',f,paddle,steel,-.045,.009,.002,back=True)
        line('Paddle | minus',f,[(k*.118,.06),(k*.124,.06)],.00055,coal,-.0447)
        if k>0:line('Paddle | plus',f,[(.121,.057),(.121,.063)],.00055,coal,-.0447)
        path3=f(*parts(through([(.047*k,-.035),(.084*k,-.05),(.107*k,-.051)],18)),-.03)
        tube('Column | control stalk',path3,.009,coal,n=20)
        tube('Column | indicator arm',f(k*np.array([.048,.105,.152,.189]),[.01,.011,.016,.023],[-.081,-.074,-.065,-.042]),.0086,coal,n=20)
        rect('Column | tip',f,.186*k,.022,.04,.021,.009,rubber,-.032,.027,.006,back=True)
        for j in range(3):line('Column | rib',f,[(k*(.192+j*.003),.016),(k*(.192+j*.003),.028)],.00044,pewter,-.0318)
    p=fillet([(-.042,-.043),(-.021,-.15),(.021,-.15),(.042,-.043)],.007)
    q=fillet([(-.024,-.063),(-.014,-.133),(.014,-.133),(.024,-.063)],.005)
    grid('Spoke | lower bridge',[f(*parts(r),z) for r,z in [(inset(p,.002),-.027),(p,-.022),(p,-.007),(inset(p,.001),-.003),(inset(p,.004),-.001),(inset(q,-.003),-.002),(q,-.007),(q,-.029),(inset(p,.002),-.027)]],[coal,steel,chrome],loop=True,colors=[0,0,1,2,1,1,0,0])
    disk('Horn | carrier',f,0,0,.075,rubber,.002,.054,.008,back=True)
    disk('Horn | padded outer',f,0,0,.072,leather,.009,.018,.007)
    disk('Horn | channel',f,0,0,.055,black,.01,.005,.002)
    disk('Horn | centre cushion',f,0,0,.051,leather,.0156,.010,.005)
    for i in (-1,1):
        p=path((.031,.001),[(.034,-.001),(.037,-.001),(.04,.001)],(.04,-.002),[(.037,-.001),(.034,-.004),(.031,-.002)],n=8)
        line('Horn | embossed sounder',f,p*[i,1],.00031,hem,.01576,loop=True)
    # Recessed safety mark under the badge.
    glyphs={'A':[[(0,0),(.43,1),(.86,0)],[(.2,.41),(.66,.41)]],'I':[[(.44,0),(.44,1)]],
        'R':[[(0,0),(0,1),(.61,1),(.81,.8),(.81,.64),(.61,.47),(0,.47)],[(.39,.47),(.86,0)]],
        'B':[[(0,0),(0,1),(.61,1),(.8,.83),(.8,.65),(.6,.51),(0,.51)],[(.6,.51),(.83,.36),(.83,.17),(.6,0),(0,0)]],
        'G':[[(.82,.82),(.64,1),(.21,1),(0,.78),(0,.21),(.23,0),(.64,0),(.82,.18),(.82,.47),(.45,.47)]]}
    for i,c in enumerate('AIRBAG'):
        for curve in glyphs[c]:
            line('Horn | AIRBAG',f,A(curve)*.00215+[(i-2.9)*.00272,-.037],.000139,coal,.01571,nv=6)
    shield(f)
    rect('Cruise | pod',f,-.096,-.051,.047,.024,.01,coal,-.012,.027,.005,back=True)
    rect('Cruise | rocker',f,-.096,-.051,.038,.017,.007,button,-.009,.007,.0025)
    for x,y in [(-1,0),(1,0),(0,1),(0,-1)]:line('Cruise | legends',f,oval(-.096+x*.011,-.051+y*.004,.00124,.00124,20),.00019,milk,-.0088,loop=True)
    x,y=.089,-.053
    disk('Mode | rotary grip',f,x,y,.0208,coal,-.0005,.041,.002,back=True)
    for r,m,z in [(.0175,chrome,.0002),(.0166,piano,.001),(.014,rubber,.0016),(.008,black,.002),(.007,button,.003)]:
        disk('Mode | push to select',f,x,y,r,m,z,.003,.00053)
    t=seq(90,0,tau,True)
    bundles('Mode | fluting',[f(x+.0208*cos(a),y+.0208*sin(a),[-.017,-.003]) for a in t],.00034,pewter,n=6)
    for a in [0,pi/2,pi,3*pi/2]:disk('Mode | detent',f,x+.012*cos(a),y+.012*sin(a),.00079,white,.002,.0007,.0002)
def instrument(n,f,r,angle=0,tach=False,scope=False,clock=False):
    disk(n+' | well',f,0,0,r,coal,.003,.02,.0016)
    disk(n+' | sapphire black',f,0,0,r-.002,dial,.004,.004,.001)
    trim(n+' | polished chapter',f,oval(0,0,r-.0003,r-.0003,144),.0054,.00133,chrome)
    a=seq(60,0,tau,True)
    if tach:a=seq(47,-.59,3.77)
    outer=r-.005
    for color,test in [(white,False),(hot,True)]:
        cells=[]
        for i,t in enumerate(a):
            if (tach and i<8)!=test:continue
            length=(.0061 if tach else .00365) if i%5==0 else (.00285 if tach else .0017)
            if test and i%5:length=.00312
            w=(.00056 if tach else .00032) if i%5==0 else (.00028 if tach else .000205)
            if test:w=.0012
            v=arr(cos(t),sin(t));u=arr(-sin(t),cos(t))
            cells.append([v*outer+u*w,v*(outer-length)+u*w,v*(outer-length)-u*w,v*outer-u*w])
        if cells:applique(n+' | indices',f,cells,color,.00425)
    if scope:
        for r1 in (.007,.015):
            line(n+' | G scale',f,oval(0,0,r1,r1,96),.00014,milk,.0045,loop=True,nv=6)
        for a in (0,pi/2):line(n+' | G axes',f,[(-outer*cos(a),-outer*sin(a)),(outer*cos(a),outer*sin(a))],.00016,milk,.0046,nv=6)
        disk(n+' | G dot',f,0,0,.00139,white,.005,.0008,.0002)
    else:
        v=arr(cos(angle),sin(angle));u=arr(-sin(angle),cos(angle))
        if clock:
            v1=arr(cos(angle-1.44),sin(angle-1.44))
            line(n+' | hour hand',f,[v1*.001,v1*r*.54],.00079,pewter,.0053)
        s=.00138 if tach else .00077
        line(n+' | counterweight',f,[-v*r*.26,v*.002],s*1.48,pewter,.0065)
        disk(n+' | collet',f,0,0,.0063 if tach else .0036,coal,.0073,.003,.0007)
        applique(n+' | luminous hand',f,[[-s*u,v*(outer-.001)-.39*s*u,v*(outer-.001)+.39*s*u,s*u]],white,.00766)
        disk(n+' | pivot',f,0,0,s*1.14,chrome,.0078,.0015,.00032)
def streets():
    # Night map in the centre display. A hand-laid interchange and local grid.
    k=3
    img=Image.new('RGB',(k*1728,k*594),(23,26,30))
    pen=ImageDraw.Draw(img)
    rng=np.random.default_rng(253)
    def draw(p,w,c):
        pts=[(int(x*k),int(y*k)) for x,y in p]
        pen.line(pts,c,int(w*k+.45),joint='curve')
    for j in range(620):
        x,y=rng.integers([0,0],[1728,594]);b=int(rng.integers(19,32))
        pen.rectangle((k*x,k*y,k*(x+rng.integers(4,48)),k*(y+rng.integers(4,49))),(b,b+3,b+6))
    for i in range(58):
        o=np.array([rng.uniform(-160,1860),rng.uniform(-30,600)])
        a=rng.choice([0,.6,1.36,-.43,1.67])+rng.uniform(-.08,.08)
        v=arr(cos(a),sin(a));u=arr(-sin(a),cos(a))
        w=rng.choice([.71,.94,1.4,1.65,2.3]);b=int(48+16*w)
        q=rng.uniform(-55,55)
        p=through([o+v*t+u*(q*smooth(-80,107,t)+t*t*.00015) for t in (-390,-165,-25,111,388)],78)
        draw(p,w,(b,b+2,b+5))
    roads=[[(0,123),(172,114),(416,105),(709,181),(832,271),(938,347),(1220,440),(1490,568),(1587,640)],
           [(304,-20),(367,125),(306,234),(254,369),(166,609)],[(1,502),(385,414),(611,345),(777,270),(858,241),(994,212),(1142,-12)],
           [(123,623),(556,452),(762,440),(1089,491),(1220,517),(1660,637)],[(1100,-13),(1019,182),(933,357),(571,594)],
           [(1104,622),(1126,370),(1240,171),(1483,145),(1766,14)],[(1390,-12),(1411,107),(1520,317),(1729,539)],
           [(366,17),(318,251),(392,408),(547,607)],[(821,-11),(875,165),(958,349),(986,613)]]
    for p in roads:
        q=through(p,127)
        draw(q,6,(13,15,18));draw(q,2.7,(175,177,181))
    paths=[[(475,628),(720,460),(925,348),(1234,217),(1440,121),(1751,-16)],[(556,-27),(686,138),(864,268),(902,350),(850,499),(796,625)]]
    for w,c in [(28,(15,17,23)),(20,(218,220,221)),(14,(86,89,96))]:
        for p in paths:draw(through(p,175),w,c)
        draw(oval(929,347,43,43,120).tolist()+[(972,347)],w,c)
    pen.ellipse((k*896,k*314,k*962,k*380),fill=(27,28,32),outline=(200,202,205),width=k*2)
    img.resize((1728,594),Image.Resampling.LANCZOS).save(work/'navigation.png')
    return texture(mat('Navigation LCD',.024,.35,emit=.85,spec=.065),work/'navigation.png',True)
def dashboard():
    group('02 • Instrument panel')
    # A single rising binnacle under the stitched crash pad, falling into the centre screen.
    def rise(y):return (1-smooth(.123,.254,abs(y-.362)))*(.064-.013*((y-.362)/.246)**2)
    def bow(y):return .017*(y/.70)**2
    def cap(y,x,z):
        return arr(x+bow(y)-.038*rise(y)/.064*smooth(.75,.44,x),y,z+rise(y)*smooth(.798,.489,x))
    y=seq(288,.702,-.702)
    section=[(.493,.796),(.462,.812),(.446,.828),(.433,.834),(.417,.834),(.412,.836),(.411,.841),(.412,.851),(.416,.856),(.421,.859),(.429,.861),(.44,.863),(.456,.864),(.482,.865)]
    section.extend([(x,.865+.014*smooth(.494,.89,x)) for x in seq(55,.49,.926)])
    def surface(x,y,z):
        xx=.67+(.328*(1-(abs(y)/.711)**2.42))
        xactual=x-(.926-xx)*smooth(.491,.926,x)
        return cap(y,xactual,z)
    grid('Dash | rolled brow',[surface(x,y,z) for x,z in section],leather)
    for i,x in enumerate([.424,.445,.455,.487]):
        p=surface(x,y,[.85999,.8637,.86426,.8652][i])
        if i==1:tube('Brow | welt',p,.0011,hem)
        else:stitch('Brow | topstitch',p)
    # Cowl wall follows the bow in the windshield foot and closes behind the fascia.
    foot=surface(.926,y,.879)
    grid('Dash | plenum',[arr(.747,y,.528),arr(foot[:,0],y,.778),foot],pitch,rev=True)
    tube('Dash | lower windshield seal',foot,.006,rubber,n=12)
    p=arr(y,.824-.016*y*y)
    for s in [-1,1]:
        x=seq(96,.104,.621)*s
        pp=surface(.845,x,.878)
        tube('Demister | recess',pp,.0058,black,n=14,ry=.011,axis=Z)
        for k in [-1,0,1]:tube('Demister | louvre',pp+[k*.004,0,.0052],.00082,coal)
    # Fascia below the overhang.
    profile=[(.78,.256),(.768,.405),(.73,.463),(.662,.474),(.554,.475),(.534,.479),(.514,.491),(.433,.586),(.421,.602),(.412,.616),(.409,.63),(.409,.686),(.41,.694),(.414,.70),(.421,.704),(.43,.705),(.462,.705),(.474,.709),(.479,.72),(.479,.834),(.50,.857)]
    grid('Dash | knee bolster',[arr(x+bow(y),y,z) for x,z in profile],pitch)
    grid('Dash | leather valance',[arr(x+bow(y)-.0007,y,z) for x,z in profile[8:17]],leather)
    for x,z in [(.413,.7),(.418,.703),(.425,.705)]:
        stitch('Dash | twin needle',arr(x+bow(y)-.00068,y,z))
    tube('Dash | lower split',arr(.4118+bow(y),y,.614),.0014,black)
    tube('Dash | glovebox',through([(.413,-.302,.616),(.418,-.32,.611),(.465,-.375,.562),(.536,-.435,.485)],37),.00124,black)
    for a,b in [(-.698,-.17),(.524,.698)]:
        v=seq(58,b,a)
        grid('Dash | inlaid brightwork',[arr(x+bow(v),v,z) for x,z in [(.48,.749),(.455,.751),(.446,.754),(.444,.756),(.444,.762),(.455,.773),(.461,.775),(.481,.775)]],[black,pewter,steel,chrome],colors=[0,1,1,3,2,2,0])
    f=face((.425,.362,.803),.18)
    p=oval(0,-.001,.205,.09,164,.66)
    pad('Gauges | visor shadow',f,p,black,0,.09,.005)
    for i,(x,y,r,a) in enumerate([(-.131,-.009,.021,-2.48),(-.079,0,.027,0),(0,.005,.048,-2.484),(.079,0,.027,.54),(.131,-.009,.021,-.62)]):
        instrument('Dial %d'%(i+1),move(f,x,y),r,a,i==2,i==1)
    g=face((.43,0,.769),.139)
    p=fillet([(-.187,-.065),(.19,-.065),(.183,.037),(.16,.070),(-.18,.07)],[.008,.009,.014,.018,.014])
    pad('PCM | housing',g,p,piano,.002,.063,.004)
    rect('PCM | back glass',g,-.009,.002,.333,.115,.008,dial,.0035,.004,.001)
    rect('PCM | night navigation',g,-.009,.002,.279,.096,.0015,streets(),.0042,.001,.0002,tex=lambda p:(p-[-.009,.002])/[.279,.096]+.5)
    c=face((.575,0,.903),.25)
    disk('Chronometer | leather pod',c,0,0,.043,pitch,0,.121,.006,back=True)
    rect('Chronometer | plinth',top((.638,0,.866)),0,0,.14,.159,.041,rubber,.009,.02,.008)
    instrument('Chronometer',c,.034,.486,clock=True)
    h=face((.408,0,.653),.018)
    rect('Climate | shadow',h,0,0,.442,.058,.016,black,.002,.008,.002)
    for k in [-1,1]:
        p=ccw(fillet([(.084,-.025),(.194,-.025),(.214,.025),(.084,.025)],.009)*[k,1])
        pad('Climate | air register',h,p,black,.003,.006,.0015)
        trim('Climate | satin surround',h,p,.010,.0034,steel)
        rim('Climate | throat',h,p,[(.0034,.008),(.005,.007),(.005,.002)],coal)
        for i in [-1,0,1]:
            z=.0117*i;w=.103+.004*i
            rect('Climate | fin',h,k*(.088+w*.5),z,w,.0023,.0011,pewter,.008,.005,.00063)
        rect('Climate | slider',h,k*.141,0,.039,.011,.003,coal,.012,.008,.0017)
        rect('Climate | tab',h,k*.141,0,.033,.006,.0015,steel,.015,.005,.0012)
    rect('Climate | switch panel',h,0,0,.154,.052,.006,rubber,.004,.005,.001)
    rect('Climate | recess',h,0,0,.151,.049,.004,black,.005,.004,.001)
    for i in range(-2,3):
        x=i*.029
        rect('Toggle | socket',h,x,.011,.022,.022,.004,coal,.011,.007,.002)
        key=plane(h(x,.007,.018),-Y,(.66,0,1))
        rect('Toggle | satin lever',key,0,0,.0206,.034,.004,steel,.004,.011,.0026,back=True)
        rect('Toggle | chamfer',key,0,-.009,.019,.002,.00095,chrome,.0044,.002,.00035)
        line('Toggle | glyph',key,[(x,.011) for x in [-.0014,.0014]],.00026,milk,.0045)
        if i in [-1,1]:line('Toggle | plus',key,[(0,.0096),(0,.0124)],.00026,milk,.0045)
def console():
    group('03 • Selector and footwells')
    # Footwell with raised toe boards and bound removable mats.
    floor=top((0,0,.19))
    pad('Tub | carpet',floor,fillet([(-.511,-1.23),(.511,-1.23),(.511,-.805),(.714,-.741),(.714,.776),(-.714,.776),(-.714,-.741),(-.511,-.805)],.018),wool,0,.026,.004)
    x=seq(20,.18,.765)
    y=seq(67,.701,-.701)
    grid('Tub | bulkhead',[arr(x,y,z) for x,z in [(.545,.185),(.609,.198),(.66,.221),(.777,.341),(.773,.562)]],wool)
    p=fillet([(-.603,-.224),(-.149,-.224),(-.149,.543),(-.205,.543),(-.236,.686),(-.461,.686),(-.495,.577),(-.603,.577)],.025)
    pad('Carpet | mats',floor,p,wool,.009,.009,.003,2)
    line('Carpet | binding',floor,inset(p,.003),.0038,pitch,.008,2,True)
    stitch('Carpet | stitch',floor(*parts(inset(p,.009)),.009),2,.00029,True,mat=coal)
    for i,(x,y,z,w,h) in enumerate([(.615,.563,.306,.088,.19),(.58,.364,.334,.123,.079),(.604,.219,.303,.052,.181)]):
        pedal=face((x,y,z),[.6,.43,.52][i])
        rect('Pedal | casting',pedal,0,0,w+.009,h+.009,.012,rubber,0,.028,.005,back=True)
        rect('Pedal | brushed face',pedal,0,0,w,h,.009,steel,.004,.01,.002)
        tube('Pedal | stem',[(x+.01,y,z),(x+.116,y,z+.046),(x+.131,y,.46)],.012,coal)
        if i==0:
            q=Polygon(rounded(0,0,w-.022,h-.025,.006))
            for a in seq(8,-.107,.107):
                t=q.intersection(LineString([(-.048,a-.063),(.048,a+.063)]))
                if not t.is_empty:pad('Pedal | slant rubber',pedal,ccw(A(t.buffer(.0045).exterior.coords)[:-1]),rubber,.0058,.003,.00094)
        elif i==1:
            for a in seq(3,-.026,.026):rect('Pedal | horizontal tread',pedal,0,a,w-.018,.008,.0039,rubber,.006,.003,.001)
        else:
            for a in [-.013,0,.013]:rect('Pedal | longitudinal tread',pedal,a,0,.0074,h-.021,.0036,rubber,.006,.003,.001)
    # Piano black bridge rises toward the bank of toggles.
    def lift(x):return .442+.168*x+.069*smooth(.218,.56,x)
    def width(x):return .110+.022*smooth(-.09,.52,x)
    def bridge(u,x,d=0):return arr(x,-u*width(x)/.11,lift(x)+d)
    cx=.075
    opening=oval(0,cx,.045,.045,152)
    panel('Console | lacquer bridge',bridge,box(-.085,-.115,.085,.531)-Polygon(opening),piano,step=.007)
    rim('Console | cup well',bridge,opening,[(-.004,-.002),(-.002,.002),(0,.0028),(.001,.002),(.003,-.004),(.0036,-.006),(.0036,-.011),(.004,-.012),(.005,-.015),(.006,-.074),(.011,-.081)],[chrome,steel,black,rubber],colors=[1,1,0,1,1,2,3,3,3,3])
    disk('Console | rubber cup coaster',bridge,0,cx,.038,dial,-.077,.005,.002)
    for t in np.arange(3)*tau/3+.52:
        u,v=cos(t),sin(t)
        p=[bridge((.04-d)*u,cx+(.04-d)*v,z) for d,z in [(0,-.016),(.005,-.02),(.009,-.027),(.01,-.036),(.01,-.062)]]
        tube('Console | spring',p,.0042,coal,n=12,axis=(u,v,0),ry=.0025)
    x=seq(95,-.128,.54)
    grid('Console | padded rail',[bridge(u,x,z) for u,z in [(-.113,-.26),(-.113,-.144),(-.112,-.02),(-.11,-.007),(-.109,-.004),(-.107,-.001),(-.104,.001),(-.097,.002),(-.088,.001),(-.085,-.003),(-.083,-.013)]],leather,2,rev=True)
    tube('Console | silver filet',bridge(-.084,x,.0005),.00215,steel,2,n=14)
    stitch('Console | top stitching',bridge(-.101,x,.00195),2)
    for s in [-1,1]:
        for j in [0,1]:
            x0=s*(.044+j*.024)
            rect('Console | touch key',bridge,x0,.325,.022,.042,.0035,coal,.004,.007,.0013,step=.007)
            line('Console | capacitive strip',bridge,[(x0-.006,.315),(x0+.006,.315)],.00049,pewter,.0047)
    for i in range(-2,3):rect('Console | auxiliary key',bridge,.023*i,.387,.021,.027,.002,button,.004,.006,.001)
    gf=top((.222,0,lift(.222)),.195)
    rect('Selector | mounting block',gf,0,0,.077,.135,.014,coal,.017,.034,.006)
    rect('Selector | satin surround',gf,0,0,.072,.131,.011,steel,.023,.013,.004)
    rect('Selector | black top',gf,0,0,.063,.119,.008,button,.024,.004,.0016)
    rect('Selector | seal',gf,0,0,.035,.049,.006,black,.026,.006,.0017)
    trim('Selector | ferrule',gf,rounded(0,0,.033,.046,.006),.028,.0023,chrome)
    grid('Selector | lever',[gf(*parts(rounded(0,y,w,l,r,12)),z) for y,w,l,r,z in [(0,.024,.03,.006,.023),(0,.025,.031,.006,.038),(-.006,.031,.044,.01,.055),(-.009,.036,.052,.011,.066),(-.009,.036,.052,.011,.077)]],coal,loop=True)
    g=plane(gf(0,-.01,.08),-Y,(1,0,.72))
    rect('Selector | palm',g,0,0,.036,.071,.01,steel,.005,.021,.006,back=True)
    rect('Selector | brushed inset',g,0,0,.027,.061,.007,nickel,.0056,.004,.0016)
    # Storage lid and tapered rear transmission tunnel
    f=top((-.216,0,.434),.023)
    rect('Console | storage',f,0,0,.214,.462,.04,pitch,0,.265,.021,back=True)
    rect('Console | armrest',f,0,0,.219,.454,.041,bolster,.059,.063,.027,back=True)
    seam('Console lid',f,rounded(0,0,.165,.399,.027,12,44),.059,loop=True,width=.003)
    tx=seq(90,-1.148,-.313)
    def tunnel(x):return .431+.096*smooth(-.84,-1.194,x)
    def tw(x):return .088+.023*smooth(-1,-.45,x)
    grid('Tunnel | rear',[arr(tx,k*tw(tx),tunnel(tx)+z) for k,z in [(1.19,-.255),(1.14,-.118),(1,-.025),(.95,-.008),(.91,-.003),(.78,0),(0,.002),(-.78,0),(-.91,-.003),(-.95,-.008),(-1,-.025),(-1.14,-.118),(-1.19,-.255)]],wool,rev=True)
    tube('Tunnel | seam',arr(tx,.85*tw(tx),tunnel(tx)-.001),.0022,pitch,2)
    stitch('Tunnel | piping',arr(tx,.8*tw(tx),tunnel(tx)),2,.00034,mat=pewter)
def pillow(n,f,length,run,cross,m,s=2,power=.69,tex=False,stripes=()):
    # Cross sections in the seat's inclined frame. Short rolled ends keep
    # the piping on the crown of the bolster, including through its taper.
    def shape(t,a):
        a,t=np.broadcast_arrays(a,t)
        scale=np.maximum(.00001,1.-np.maximum(0.,1.-np.minimum(t,length-t)/run)**2.7)**.44
        x,w,z,h=cross(t)
        u=x+w*scale*sgpow(cos(a),power)
        d=z+h*scale*sgpow(sin(a),power)
        return f(u,t,d)
    ts=np.r_[run*(1-cos(seq(13,.004,pi/2)))[:-1],seq(max(10,int((length-2*run)/.008)),run,length-run),length-run*(1-cos(seq(13,.004,pi/2)))[:-1][::-1]]
    a=seq(112,0,tau,True)
    t,a=np.meshgrid(ts,a,indexing='ij')
    p=shape(t,a)
    uv=None
    if tex:
        # Add the developed length at the rolled ends to the axial coordinate.
        depth=cross(t)[3]
        tang=np.minimum(t,length-t)/run
        w=np.maximum(.00001,1.-np.maximum(0.,1.-tang)**2.7)**.44
        developed=t+np.sign(t-length/2)*depth*(1-w*abs(sgpow(sin(a),power))) * (1-smooth(.9,1.5,tang))
        uv=arr(p[:,:,1],developed)/.104
    if tex:
        # The underside returns into plain hide below the seam.
        use=(sin(a[:-1]+pi/112)<.08).astype(np.int32)
        grid(n,p,[m,bolster],s,loop=True,rev=True,uvs=uv,mi=use.ravel())
    else:grid(n,p,m,s,loop=True,rev=True)
    # Cap the tiny planar ends of each roll.
    for i in [0,-1]:
        v=p[i];k=np.arange(1,len(v)-1)
        obj(n+' | tucked end',v,arr(0,k,k+1),bolster if tex else m,s,reverse=i<0,shade=False,uvs=arr(v[:,1],t[i])/.086 if tex else None)
    for a0 in stripes:
        t=seq(120,.001,length-.001)
        tube(n+' | piping',shape(t,a0),.00084,hem,s,n=8)
        for da in (-.0033,.0033):
            p=shape(t,a0)
            axis=unit(shape(t,a0+.01)-shape(t,a0-.01))
            stitch(n+' | stitching',p+axis*da,s,r=.00036,pitch=.004)
def times(f,u=0,v=0,d=0):return lambda x,y,z=0:f(x+u,y+v,z+d)
def buckle(name,p,lean):
    f=top(p,lean)
    rect(name+' | buckle',f,0,0,.035,.059,.009,coal,0,.115,.005,2,back=True)
    rect(name+' | mouth',f,0,0,.03,.053,.006,black,.0008,.008,.0019,2)
    rect(name+' | release',f,.004,0,.017,.044,.004,red,.0027,.006,.0017,2)
def seats():
    for rear in [False,True]:
        name='Rear' if rear else 'Sport'
        group(('06 • Rear seats' if rear else '04 • Front seats'))
        cy=.304 if rear else .365
        x0=-1.116 if rear else -.367
        base=.37 if rear else .294
        length=.392 if rear else .525
        width=.199 if rear else .237
        rise=.124 if rear else .106
        B=top((x0,cy,base),rise)
        if not rear:
            for j in [-1,1]:
                g=top((-.107,cy+j*.157,.231))
                rect('Sport | seat runner',g,0,0,.043,.596,.011,coal,.003,.042,.005,2)
                rect('Sport | rail cap',g,0,-.028,.038,.439,.009,pewter,.017,.018,.004,2)
            rect('Sport | underframe',B,0,.233,.437,.483,.035,rubber,-.018,.047,.013,2,back=True)
            # Fore/aft and squab adjustment on the outboard valance.
            out=plane((-.116,.59,.291),-X,Z)
            rect('Sport | side casing',out,0,0,.418,.088,.041,coal,.001,.041,.016,2,back=True)
            rect('Sport | seat switch',out,-.051,.005,.092,.025,.009,steel,.009,.012,.004,2)
            disk('Sport | lumbar switch',out,.035,0,.024,pewter,.008,.014,.003,2)
            line('Sport | rake lever',out,[(.097,-.016),(.131,.024)],.011,steel,.008,2)
        else:
            rect('Rear | raised plinth',B,0,.199,.405,.449,.052,wool,-.005,.215,.026,2,back=True)
        def under(t):
            return 0,width*(.966+.027*sin(t*pi/length)),-.009,.045 if not rear else .035
        pillow(name+' | cushion casing',B,length,.046,under,leather,power=.46)
        splits=[.028,.193,.304,.381] if rear else [.03,.218,.402,.524]
        for i,(lo,hi) in enumerate(zip(splits,splits[1:])):
            def base_pad(t):
                a=(t+lo)/length
                return 0,width*(.726+.042*a),.034+.005*bell(a,.82,.31),.032 if not rear else .024
            pillow(name+' | ventilated squab',times(B,v=lo-.004),hi-lo+.008,.028,base_pad,perf,tex=True,power=.507)
        for k in (-1,1):
            def roll(t):
                a=t/length
                return k*width*(.81+.02*a),width*(.193+.021*bell(a,.38,.32)),.039+.012*sin(pi*a),.055+.027*bell(a,.47,.39)-.021*a
            pillow(name+' | thigh roll',times(B,v=.01),length-.012,.048,roll,bolster,power=.806,stripes=[pi/2-.255*k])
        # Scooped lumbar surface, broad shoulders and a separate reverse shell.
        lean=.295 if rear else .332
        H=.557 if rear else .727
        F=plane((x0-.009,cy,base+.003),Y,(-lean,0,1))
        def shoulder(v):
            t=v/H
            return width*(.978+.054*bell(t,.32,.26)-(.163 if rear else .38)*smooth(.67,1.05,t))
        def back(t):return 0,shoulder(t),-.005,.052+.012*bell(t,.45,.22)
        pillow(name+' | backrest shell',F,H,.064,back,pitch,power=.558)
        def reverse(t):return 0,shoulder(t+.062)*.854,-.042,.029
        pillow(name+' | rear cover',times(F,v=.062),H-.086,.056,reverse,leather,power=.55,stripes=[-1.02,-2.121])
        spans=[.063,.22,.326,.479] if rear else [.052,.212,.348,.511,.648]
        for i,(lo,hi) in enumerate(zip(spans,spans[1:])):
            def pad_shape(t):
                a=(t+lo)/H
                return 0,shoulder(t+lo)*.748,.052+.016*bell(a,.296,.185),.038 if rear else .046
            pillow(name+' | perforated back',times(F,v=lo-.006),hi-lo+.012,.024,pad_shape,perf,tex=True,power=.51)
        for k in [-1,1]:
            def side(t):
                a=t/H;w=shoulder(t)
                return k*w*.795,w*(.19+.036*bell(a,.31,.21)),.058+(.025 if rear else .047)*bell(a,.38,.27),.064+(.007 if rear else .027)*bell(a,.42,.235)-.021*smooth(.71,.99,a)
            pillow(name+' | shoulder bolster',times(F,v=.013),H-.035,.065,side,bolster,power=.815,stripes=[pi/2-k*.248])
        # Head cushion with a continuous inset seam around the face.
        p=F(0,H+(.001 if rear else .038),.091)
        if not rear:
            for k in (-1,1):tube('Sport | headrest post',[F(k*.068,H-.085,.018),F(k*.068,H+.041,.018)],.0083,pewter,2,n=24)
        hf=plane(p,Y,(-.14,0,1))
        w,h=(.116,.061) if rear else (.132,.102)
        a=seq(132,0,tau,True)
        def head(t):
            u=sgpow(cos(a),.563);v=sgpow(sin(a),.563)
            return hf(t*w*u*(1-.042*t*v),t*h*v,.063*(1-t*t*.195))
        shape=[hf(*(parts(oval(0,0,w*k,h*k,132,.563))),d) for k,d in [(.61,-.074),(.838,-.068),(.94,-.055),(.986,-.038),(1,-.015),(.999,.01),(.98,.028),(.952,.041),(.907,.049)]]
        shape+=[head(k) for k in seq(16,.866,.04)]
        grid(name+' | head restraint',shape,bolster,2,loop=True)
        for i in (0,-1):
            j=np.arange(1,131)
            obj(name+' | bolster close',shape[i],arr(0,j,j+1),bolster,2,reverse=i==0)
        tube(name+' | headrest cord',head(.855),.00093,hem,2,loop=True)
        stitch(name+' | headrest topstitch',head(.817),2,loop=True)
        if rear:buckle(name,(-.984,.114,.518),-.39)
        else:buckle(name,(-.278,.126,.46),-.25)
def doors():
    group('07 • Doors and side pockets')
    def door(x,z,d=0):return arr(x,.723+.016*bell(x,-.11,.49)+.012*bell(z,.652,.188)-d,z)
    # The bolsters travel fore and aft on the curved inner wall.
    edgep=fillet([(-.531,.893),(-.462,.39),(-.354,.241),(.642,.244),(.698,.88)],[.016,.053,.082,.066,.018])
    pad('Door | inner panel',door,edge(edgep),pitch,.013,.04,.011,2,step=.014,back=True)
    def waist(x):return .893+.014*smooth(.2,-.509,x)-.006*smooth(.282,.7,x)
    def saddle(x,z,d=0):return door(x,waist(x)+z,d+.005*smooth(-.43,.45,x))
    cap=fillet([(-.489,-.123),(.194,-.123),(.286,-.044),(.651,-.044),(.653,-.006),(-.52,-.006)],.016)
    pad('Door | rolled cap',saddle,edge(cap),leather,.049,.059,.012,2,step=.009,back=True)
    x=seq(126,-.498,.628)
    seam('Door | twin detail',saddle,arr(x,-.065+.037*smooth(-.433,.421,x)),.049,2,width=.0043)
    x=seq(131,-.501,.61)
    tube('Door | window channel',saddle(x,-.007,-.007),.008,rubber,2,n=16)
    panel_p=fillet([(-.447,.766),(.225,.766),(.202,.739),(-.43,.743)],.006)
    pad('Door | bright rail',door,edge(panel_p),steel,.041,.028,.005,2,step=.008)
    line('Door | dark underside',door,[(-.43,.743),(-.26,.742),(-.111,.741),(.095,.739),(.205,.738)],.002,pewter,.037,2)
    # Broad, chamfered aluminium pull with a scooped black back.
    p=fillet([(.203,.729),(.3,.829),(.429,.836),(.367,.733)],[.026,.032,.024,.022],18)
    q=fillet([(.241,.747),(.316,.813),(.393,.816),(.349,.749)],[.016,.021,.015,.019],18)
    pad('Door | release recess',door,p,black,.017,.007,.003,2,step=.007)
    loops=[(p,.012),(p,.031),(inset(p,.002),.04),(inset(p,.005),.044),(inset(p,.008),.045),(inset(q,-.004),.046),(q,.044),(inset(q,.003),.04),(inset(q,.008),.023),(inset(q,.013),.016)]
    grid('Door | release lever',[door(*parts(a),z) for a,z in loops],[rubber,nickel,steel,chrome,coal],2,loop=True,colors=[0,1,2,3,2,3,2,4,0])
    # Ventilated centre, recessed map pocket and the forward speaker.
    p=path((-.34,.433),[(-.362,.484),(-.396,.611),(-.374,.654)],[(-.352,.7),(-.269,.697),(-.16,.697)],[(.144,.70),(.338,.7),(.398,.669)],[(.427,.651),(.214,.491),(.14,.454)],(-.34,.433),closed=True,n=.007)
    pad('Door | underlay',door,p,hem,.022,.015,.006,2,step=.009)
    panel('Door | perforated insert',lambda x,z:door(x,z,.023),Polygon(inset(ccw(p),.005)),perf,2,step=.008,uvfun=lambda p:p/.099)
    q=path((-.358,.451),[(-.383,.561),(-.411,.635),(-.382,.666)],[(-.362,.7),(-.319,.707),(-.211,.708)],[(.181,.707),(.35,.724),(.415,.682)],[(.469,.647),(.546,.549),(.616,.521)],n=.005)
    tube('Door | arched bolster',door(*parts(q),.03),.014,leather,2,n=18)
    seam('Door | trailing seam',door,q,.0437,2,width=.0039)
    p=fillet([(-.347,.31),(-.324,.424),(.274,.45),(.374,.562),(.473,.595),(.273,.301)],.029)
    pad('Door | map pocket felt',door,edge(p),wool,.027,.015,.005,2,step=.012)
    p=fillet([(-.4,.454),(-.307,.449),(-.178,.35),(.539,.347),(.562,.304),(-.318,.29)],.027)
    pad('Door | lower pocket',door,edge(p),rubber,.072,.063,.023,2,step=.009)
    p=fillet([(.258,.344),(.437,.593),(.58,.526),(.56,.363)],[.062,.032,.046,.038],20)
    pad('Door | woofer surround',door,p,rubber,.062,.052,.012,2,step=.007)
    q=inset(p,.013)
    trim('Door | bright surround',door,q,.066,.0036,steel,2)
    panel('Door | perforated grille',lambda x,z:door(x,z,.063),Polygon(inset(q,.002)),speaker,2,step=.007,uvfun=lambda q:q/.112)
    # Sculpted grab handle: a thick level rest that sweeps into a return.
    arm=path((-.366,.667,.47),[(-.185,.66,.469),(-.026,.66,.477),(.123,.66,.48)],[(.212,.66,.481),(.246,.658,.491),(.286,.658,.526)],[(.324,.658,.559),(.369,.651,.618),(.376,.666,.637)],[(.38,.685,.653),(.343,.716,.665),(.329,.742,.667)],n=.004)
    t=np.linspace(0,1,len(arm))
    thick=smooth(.814,.565,t)
    r=.029+thick*.019
    a=seq(64,0,tau,True)
    def section(a):
        v=unit(np.gradient(arm,axis=0))
        b=unit(np.cross(v,-Y))
        u=np.cross(b,v)
        return arm[:,None]+u[:,None]*((r+.003)[:,None]*sgpow(cos(a),.692)[None,:])[:,:,None]+b[:,None]*((.031+.008*thick)[:,None]*sgpow(sin(a),.66)[None,:])[:,:,None]
    grid('Door | flowing armrest',section(a),bolster,2,loop=True)
    for da in [-.028,.028]:
        stitch('Door | saddle seam',section(A([-.195+da]))[:,0],2)
    tube('Door | grip welt',section(A([-.195]))[:,0],.00094,hem,2)
    bf=plane(arm[0],-Y,Z)
    pad('Door | arm cap',bf,oval(0,0,.051,.039,64,.67),bolster,.023,.03,.021,2)
    # Window switches in a tilted panel adjoining the handle.
    for s in [1,-1]:
        f=top((.209,.683,.538),.281)
        rect('Door | switch plinth',f,0,0,.095,.166,.017,pitch,0,.075,.009,s)
        rect('Door | inlay',f,0,0,.077,.15,.013,coal,.003,.008,.003,s)
        for i in range(4 if s==1 else 1):
            x,y=(.016*(1 if i%2 else -1),-.045+.033*(i//2)) if s==1 else (0,.003)
            rect('Door | window switch',f,x,y,.03,.031,.003,button,.006,.007,.0017,s)
            line('Door | window glyph',f,rounded(x,y,.011,.007,.0011,4),.00041,milk,.0066,s,True)
            line('Door | highlight',f,[(x-.011,y-.011),(x+.011,y-.011)],.00056,pewter,.0065,s)
        if s==1:
            disk('Door | mirror collar',f,0,.04,.023,black,.005,.008,.002,s)
            disk('Door | mirror control',f,0,.04,.02,button,.008,.008,.002,s)
            for a in seq(4,0,tau,True):
                line('Door | direction',f,oval(.012*cos(a),.04+.012*sin(a),.0023,.0023,3,tilt=a),.00039,milk,.0084,s,True)
    x=seq(99,-.717,.774)
    grid('Tub | sill',[arr(x,y,z) for y,z in [(.686,.167),(.671,.195),(.67,.244),(.68,.261),(.713,.286),(.725,.292),(.76,.296),(.764,.419)]],wool,2,rev=True)
    rect('Tub | sill plate',top((-.01,.687,.268)),0,0,.031,.782,.012,nickel,.004,.013,.004,2)
    rect('Tub | kick trim',plane((.696,.699,.461),X,Z),0,0,.182,.533,.034,pitch,0,.061,.018,2)
def web(n,knots,latch,s=2):
    p=resample(through(knots,128),115)
    v=unit(np.gradient(p,axis=0))
    side=unit(np.cross(v,-Y if n.startswith('Front') else X))
    normal=unit(np.cross(side,v))
    d=np.r_[0,np.cumsum(vlen(np.diff(p,axis=0)))]
    w=.0228
    ts=seq(10,-w,w)
    g=np.array([p+side*t+normal*.00112*(1-(t/w)**2) for t in ts])
    grid(n+' | webbing',g,belt,s,rev=True,uvs=arr(d,ts[:,None])/.106)
    for edge in (g[0],g[-1]):
        tube(n+' | selvage',edge,.00071,coal,s,n=8)
    a=round(latch*114)
    f=plane(p[a],-side[a],-v[a])
    rect(n+' | sliding guide',f,0,0,.061,.022,.007,button,.005,.011,.003,s,back=True)
    rect(n+' | slot',f,0,.002,.049,.006,.002,black,.006,.004,.0012,s)
    q=fillet([(-.026,-.006),(.026,-.006),(.012,-.016),(.011,-.043),(-.011,-.043),(-.012,-.016)],.004)
    pad(n+' | tongue',f,q,steel,.006,.003,.00069,s,back=True)
    rect(n+' | catch',f,0,-.03,.014,.017,.002,black,.0067,.003,.00053,s)
def rear():
    group('09 • Quarter trim and rear deck')
    # Shallow load shelf between the rear seats and the heated backlight.
    f=plane((-1.346,0,.906),Y,(-.257,0,1))
    rect('Rear | bulkhead',f,0,-.328,1.029,.733,.043,wool,0,.046,.012,back=True)
    g=top((-1.439,0,.929),-.012)
    p=fillet([(-.533,.148),(-.472,-.144),(.472,-.144),(.533,.148)],.048)
    pad('Shelf | top',g,edge(p),leather,0,.053,.014,step=.012,back=True)
    seam('Shelf | edge',g,inset(p,.026),0,loop=True)
    rect('Shelf | register',g,0,-.069,.876,.059,.022,black,.003,.009,.002)
    trim('Shelf | surround',g,rounded(0,-.069,.876,.059,.022,12,55),.005,.0039,pewter)
    for j in range(-15,16):
        x=.027*j
        rect('Shelf | slat',g,x,-.069,.004,.047,.0019,nickel,.006,.008,.0012)
    for j in [-1,1]:
        line('Shelf | vent rail',g,[(-.433,-.069+j*.012),(.433,-.069+j*.012)],.00124,coal,.005)
    def width(x,z):
        # Contract under the cant rail and bridge smoothly around the wheelhouse.
        short=.516+.203*smooth(-.836,-.495,x)
        high=.541+.167*smooth(-1.431,-.536,x)
        return short+(high-short)*smooth(.728,.888,z)
    def side(x,z,d=0):return arr(x,width(x,z)-d,z)
    def rise(x):return .902+.041*smooth(-.447,-1.347,x)
    def cap(x,j,d=0):return side(x,rise(x)+j,d)
    x=seq(120,-1.427,-.423)
    grid('Quarter | carpeted liner',[side(x,z,0) for z in seq(85,.17,.861)],wool,2)
    grid('Quarter | leather waist',[cap(x,z,d) for z,d in [(-.17,-.003),(-.162,.006),(-.148,.014),(-.103,.019),(-.046,.022),(-.026,.02),(-.012,.014),(-.008,.002),(-.006,-.023)]],leather,2)
    seam('Quarter | French seam',cap,arr(x,-.046),.0221,2)
    grid('Quarter | satin rib',[cap(x,z,d) for z,d in [(-.146,0),(-.144,.016),(-.142,.022),(-.136,.024),(-.118,.025),(-.116,.024),(-.113,.015)]],[coal,pewter,steel,chrome],2,colors=[0,1,1,2,3,1])
    # The return blends into the B pillar and the rear sill.
    x=seq(113,-1.38,-.479)
    where=E.quarter(x,.4)
    grid('Quarter | upper ledge',[cap(x,-.012,.002),cap(x,-.01,-.022),where-[0,.015,.017],where-[0,.012,.009]],pitch,2)
    trimf=plane((-.783,.532,.683),(.85,.53,0),Z)
    p=fillet([(-.131,-.118),(-.131,.056),(.115,.063),(.112,-.125)],.04)
    # Speaker plane is fitted to the inner panel above the wheelhouse.
    def sp(u,v,d=0):
        z=.682+v
        return side(-.722+.76*u,z,.008+d)
    pad('Quarter | speaker',sp,edge(p),pitch,.015,.02,.009,2,step=.009)
    q=inset(p,.012)
    trim('Quarter | bright edge',sp,edge(q),.018,.004,steel,2)
    panel('Quarter | grille',lambda u,v:sp(u,v,.016),Polygon(inset(q,.003)),speaker,2,step=.005,uvfun=lambda p:p/.123)
    rest=fillet([(-.82,.562),(-.78,.575),(-.469,.572),(-.381,.284),(-.733,.245)],.048)
    def restf(x,z,d=0):return side(x,z,d*.77*smooth(-.901,-.678,x))
    pad('Quarter | elbow pad',restf,edge(rest),leather,.058,.063,.021,2,step=.009,back=True)
    x=seq(61,-.8,-.482)
    stitch('Quarter | elbow seam',restf(x,.55,.0582),2)
    g=plane((-1.222,.529,.902),Y,(-.43,0,1))
    rect('Rear belt | outlet',g,0,0,.094,.054,.024,coal,.013,.034,.01,2,back=True)
    rect('Rear belt | slot',g,0,.003,.058,.018,.007,black,.014,.006,.003,2)
    web('Rear belt',[(-1.213,.529,.909),(-1.135,.511,.863),(-1.012,.488,.785),(-.92,.481,.676),(-.838,.49,.566),(-.762,.534,.397)],.48)
    group('05 • Front restraints')
    g=plane((-.532,.629,1.047),X,(-.24,-.41,1))
    rect('Front belt | height adjuster',g,0,0,.074,.112,.026,coal,.006,.037,.011,2,back=True)
    rect('Front belt | pass through',g,0,0,.061,.034,.014,pitch,.014,.016,.005,2,back=True)
    rect('Front belt | opening',g,0,0,.049,.014,.006,black,.016,.009,.003,2)
    web('Front belt',[(-.532,.613,1.048),(-.529,.609,1.019),(-.49,.615,.862),(-.444,.624,.68),(-.393,.636,.464),(-.359,.63,.25)],.434)
def liner():
    group('08 • Headlining and mirror')
    def crown(x,y):return E.cap_fun(x,y)-arr(0,.013*y/.532,.025)
    def side(x,t):
        # Fade the tuck where the two rails meet to avoid reversing the
        # section near the foot of the windscreen.
        taper=smooth(.646,.413,x)*smooth(-1.605,-1.31,x)
        return E.quarter(x,t)-arr(0,.013+.01*taper*sin(t*pi/.4),.025-.017*taper*t/.4)
    # The cant rails, pillars and headlining use the body builder's surface charts.
    pane=Polygon(E.qwindow_uv()).buffer(-.009)
    outline=box(-1.584,0,.661,.4)
    panel('Headlining | suede sail and pillars',side,outline-pane,felt,2,-1,step=.008,uvfun=lambda p:p/.137)
    p=A(pane.exterior.coords)[:-1]
    tube('Headlining | glass lip',at(side,p),.0064,rubber,2,n=12,loop=True)
    grid('Headlining | side reveal',[at(side,p),at(E.quarter,p)-[0,.004,.004]],rubber,2,loop=True)
    x,z=parts(E.quarter_window())
    p=E.quarter_uv(arr(x,np.maximum(z,E.FOOT(E.FOOT_X(x))[...,2]+.004)))
    p=through([(-.486,.398),(-.515,.299),(-.552,.204),(-.596,.047)],64)
    tube('Headlining | pillar trim',at(side,p),.016,coal,2,18,axis=(1,0,0),ry=.009)
    x=seq(135,-.52,.646)
    foot=side(x,.4)
    grid('Headlining | waist seal',[foot,foot-[0,.005,.011],arr(x,.704,.849)],rubber,2)
    front=Polygon(rounded(.6455,0,.754,1.023,.059,21,91))
    back=Polygon(rounded(-1.1935,0,.692,1.012,.052,21,91))
    skylight=Polygon(rounded(-.354,0,.782,.872,.078,28,82))
    panel('Headlining | panoramic surround',crown,box(-1.582,-.532,1.017,.532)-front-back-skylight,felt,sg=-1,step=.009)
    for i,hole in enumerate([front,back,skylight]):
        p=A(hole.exterior.coords)[:-1]
        tube('Headlining | aperture',at(crown,p),.0068,rubber,n=12,loop=True)
        grid('Headlining | reveal',[at(crown,p),at(E.cap_fun,p)-[0,0,.0036]],pitch,loop=True)
    for low,high in [(-1.582,-1.541),(.875,1.017)]:
        x=seq(17,low,high)
        outer=crown(x,.532)
        grid('Headlining | pillar foot',[outer,outer-[0,.007,.059]],felt,2)
    # Rounded visors and a recessed console under the header rail.
    def visor(u,v,d=0):
        x=.161+v
        y=.3+u
        return arr(x,y,1.234-.33*v-.226*y*y-d)
    rect('Visor | padded panel',visor,0,0,.361,.135,.028,felt,.023,.033,.012,2,back=True)
    rect('Visor | catch',visor,-.132,.038,.052,.026,.012,rubber,.026,.007,.003,2)
    rect('Visor | pivot',visor,.14,.042,.058,.026,.01,coal,.025,.008,.003,2)
    dome=plane((.163,0,1.224),Y,(1,0,-.33))
    rect('Overhead | carrier',dome,0,0,.222,.169,.043,pitch,.024,.053,.021,back=True)
    rect('Overhead | control lens',dome,0,0,.166,.126,.023,piano,.029,.018,.009)
    rect('Overhead | rocker',dome,0,0,.042,.081,.007,button,.034,.015,.004)
    for k in [-1,1]:
        rect('Overhead | bezel',dome,k*.079,0,.008,.09,.0038,nickel,.035,.014,.003)
        rect('Overhead | light guide',dome,k*.047,0,.044,.021,.006,coal,.031,.007,.002)
        rect('Overhead | lamp',dome,k*.047,.001,.034,.006,.002,milk,.032,.004,.001)
        for j in [-1,1]:rect('Overhead | key',dome,k*.043,j*.027,.032,.019,.004,button,.032,.009,.002)
    line('Overhead | symbol',dome,rounded(0,0,.013,.009,.003,6),.00039,milk,.0346,loop=True)
    g=face((.31,0,1.124),-.058)
    p=fillet([(-.106,-.031),(.106,-.031),(.128,.032),(-.128,.032)],[.018,.018,.017,.017],18)
    pad('Mirror | housing',g,p,rubber,.003,.041,.009,back=True)
    trim('Mirror | bezel',g,p,.007,.004,piano)
    mirror=mat('Electrochromic mirror',(.51,.55,.56),.069,.973)
    panel('Mirror | silver',lambda x,y:g(x,y,.005-.0015*(x/.125)**2),Polygon(inset(p,.004)),mirror,step=.005)
    rect('Mirror | dimmer',g,0,-.032,.036,.011,.005,coal,-.001,.015,.003,back=True)
    tube('Mirror | neck',through([(.331,0,1.14),(.308,0,1.177),(.24,0,1.216),(.193,0,1.224)],40),.017,coal,n=24)
    rect('Mirror | sensor module',dome,0,.105,.126,.119,.035,rubber,.021,.031,.014,back=True)
def assemble():
    # Append independent copies. The master unit remains unlinked from the scene,
    # with four true collection instances sharing the two subassemblies.
    with bpy.data.libraries.load(str(ROOT/'exterior.blend'),link=False) as (src,dst):
        dst.collections=['Exterior']
    exterior=dst.collections[0]
    sc.collection.children.link(exterior)
    with bpy.data.libraries.load(str(ROOT/'wheel_unit.blend'),link=False) as (src,dst):
        dst.collections=['Wheel']
    master=dst.collections[0];master.use_fake_user=True
    wheels=bpy.data.collections.new('Wheels')
    sc.collection.children.link(wheels)
    for name,x,y,z in [('Front',1.225,.7915,.343),('Rear',-1.225,.8,.361)]:
        coll=master.children['Wheel.'+name]
        for k in [-1,1]:
            o=bpy.data.objects.new('Wheel.'+name+('.L' if k==1 else '.R'),None)
            wheels.objects.link(o)
            o.empty_display_size=.048
            o.instance_type='COLLECTION';o.instance_collection=coll
            o.scale.y=k
            o.location=(x,k*y,z)
    sc['Wheelbase']=2.45
    sc['Tracks']=[1.583,1.600]
    sc['Coordinates']='Axle midpoint • X forward • Y left • Z up • tyres at zero'
    bpy.context.view_layer.update()
    log('Assembly ready')
def grain_maps():
    # Fine milled hide and velour at a consistent physical pitch. Put the
    # variation in the base swatches as well as the Cycles micro-relief.
    from scipy.spatial import cKDTree
    rnd=np.random.default_rng(448)
    n=1024
    v,u=np.mgrid[0:n,0:n]/n
    noise=rnd.normal(size=u.shape)
    def field(s):
        a=gaussian_filter(rnd.normal(size=u.shape),s,mode='wrap')
        return a/a.std()
    p=arr(u+field(6)*.0011,v+field(7)*.0014)%1
    d=cKDTree(rnd.random((14500,2)),boxsize=1.).query(p,k=2)[0]
    crease=np.exp(-((d[:,:,1]-d[:,:,0])/.00114)**1.56)
    hide=.062*noise+.075*field(1.4)+.022*field(3.5)-.205*(crease-crease.mean())
    plush=.23*noise+.136*field(.94)+.056*field(3.6)
    for m,k,base,amount,name in [(leather,hide,33,1.,'nappa'),(bolster,hide,40,.99,'hide'),(pitch,hide,26,1.,'grain'),(wool,plush,27,1.,'carpet'),(felt,plush,38,.72,'suede')]:
        im=np.clip((base*(1.+k*amount))[:,:,None]*[.992,1.,1.034],3,255).astype(np.uint8)
        height_tiles[name]=im[:,:,0].astype(float)
        Image.fromarray(im).save(work/(name+'.png'))
        texture(m,work/(name+'.png'),relief=.009 if m==wool else .0036)
    for o in interior.all_objects:
        me=o.data
        if not set([leather,bolster,pitch,wool,felt]).intersection(me.materials[:]) or me.uv_layers:continue
        verts=np.empty((len(me.vertices),3),np.float32)
        ids=np.empty(len(me.loops),np.int32)
        normal=np.empty((len(me.polygons),3),np.float32)
        sizes=np.empty(len(me.polygons),np.int32)
        me.vertices.foreach_get('co',verts.ravel());me.loops.foreach_get('vertex_index',ids)
        me.polygons.foreach_get('normal',normal.ravel());me.polygons.foreach_get('loop_total',sizes)
        axis=np.repeat(np.argmax(abs(normal),axis=1),sizes)
        coords=verts[ids[:,None],(axis[:,None]+[1,2])%3]
        uv=me.uv_layers.new(name='Leather')
        uv.data.foreach_set('uv',np.ascontiguousarray(coords/.123,dtype=np.float32).ravel())
    log('Surface swatches')
def save(name):
    merged=name=='car'
    if merged:eye,target=(5.36,4.49,2.056),(0,0,.685)
    else:eye,target=(-.36,.33,1.046),(.421,.196,.712)
    for screen in bpy.data.screens:
        if not screen.name.startswith('Layout'):continue
        for area in screen.areas:
            if area.type!='VIEW_3D':continue
            sp=area.spaces.active
            sp.clip_start=.005
            sp.clip_end=300
            sp.lens=54 if merged else 30
            rv=sp.region_3d
            rv.view_distance=(Vector(target)-Vector(eye)).length
            rv.view_location=target
            rv.view_rotation=(Vector(target)-Vector(eye)).to_track_quat('-Z','Y')
            rv.view_perspective='PERSP'
            sp.overlay.show_overlays=False
            sp.shading.type='SOLID'
            sp.shading.color_type='MATERIAL';sp.shading.studio_light='paint.sl'
            sp.shading.type='MATERIAL';sp.shading.studio_light='studio.exr'
            sp.shading.studiolight_rotate_z=.20
            sp.shading.studiolight_background_alpha=.36
            sp.shading.studiolight_background_blur=.91
    bpy.ops.file.pack_all()
    assert not [o for o in sc.objects if o.type not in ('MESH','EMPTY')]
    assert all(im.packed_file for im in bpy.data.images if im.source=='FILE')
    bpy.ops.wm.save_as_mainfile(filepath=str(ROOT/(name+'.blend')),compress=True)
    log('Saved',name)
def export():
    # Make the hierarchy explicit for glTF without touching the saved
    # instances. Keep one shared mesh per component on each axle.
    # Cycles reads bump heights. Deliver actual tangent-space normals to glTF.
    for m in [leather,bolster,pitch,wool,felt,perf,grip,speaker,belt]:
        nt=m.node_tree
        b=shader(m)
        name=Path(bpy.path.abspath(b.inputs['Base Color'].links[0].from_node.image.filepath)).stem
        values=height_tiles[name]
        height=gaussian_filter(values,.64,mode='wrap')
        def delta(i):return np.roll(height,-1,i)-np.roll(height,1,i)
        strength=.018 if m in (grip,perf,speaker,belt) else .012
        normal=unit(arr(-delta(1)*strength,delta(0)*strength,1.))
        name=name+'_normal'
        path=work/(name+'.png')
        Image.fromarray(np.rint(127.5*(normal+1)).astype(np.uint8)).save(path)
        im=bpy.data.images.load(str(path))
        im.colorspace_settings.name='Non-Color'
        tex=nt.nodes.new('ShaderNodeTexImage');tex.image=im
        normalnode=nt.nodes.new('ShaderNodeNormalMap')
        nt.links.new(tex.outputs['Color'],normalnode.inputs['Color'])
        nt.links.new(normalnode.outputs[0],b.inputs['Normal'])
    wheels=bpy.data.collections['Wheels']
    for inst in list(wheels.objects):
        coll=inst.instance_collection
        inst.instance_type='NONE';inst.instance_collection=None
        for o in coll.objects:
            if o.type!='MESH':continue
            child=o.copy()
            child.name=inst.name+' | '+o.name.partition(' | ')[2]
            wheels.objects.link(child)
            child.parent=inst
    for i,key in enumerate(['Carbon ceramic | silicon carbide','Sidewall | moulded stipple','Vulcanised satin','Road compound']):
        path=ROOT/'wheel_preview'/('finish%d.png'%i)
        if path.exists():texture(bpy.data.materials[key],path)
    def root(c,parent=None):
        members=list(c.objects)
        ob=bpy.data.objects.new(c.name,None)
        c.objects.link(ob);ob.parent=parent
        for o in members:
            if o.parent is None:o.parent=ob
        for sub in c.children:root(sub,ob)
    for c in sc.collection.children:root(c)
    bpy.context.view_layer.update()
    bpy.ops.export_scene.gltf(filepath=str(ROOT/'car.glb'),export_format='GLB',export_animations=False,export_apply=False,export_cameras=False,export_lights=False,export_materials='EXPORT',export_yup=True,export_normals=True,export_tangents=True)
    log('Exported GLB')
def build():
    for fn in (wheel,dashboard,console,seats,doors,rear,liner,grain_maps):fn()
    bpy.context.view_layer.update()
    save('interior')
    assemble()
    save('car')
    export()
if __name__=='__main__':build()
