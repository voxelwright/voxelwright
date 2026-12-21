"""Toro Furia 6.0 cockpit | Blender 4.2 LTS. Dimensions in mm at design time.
Pass -- OUTPUT after building the exterior and wheel masters.
"""
import os,sys,math,time,json,struct
from pathlib import Path
if '--' not in sys.argv or sys.argv.index('--') + 1 == len(sys.argv):
    raise SystemExit('Pass -- OUTPUT for the vehicle build directory')
root = Path(sys.argv[sys.argv.index('--') + 1]).expanduser().resolve()
root.mkdir(parents=True, exist_ok=True)
here = root / 'cabin'
here.mkdir(exist_ok=True)
sys.path.append(os.environ['TORO_PY_LIB'])
import bpy, numpy as np, bmesh, cv2, shapely, triangle
from shapely.geometry import Point, Polygon, LineString, box
from shapely.geometry.polygon import orient
from scipy.interpolate import CubicSpline,PchipInterpolator
from scipy.ndimage import gaussian_filter,map_coordinates
from scipy.spatial import cKDTree
from mathutils import Vector
from numpy import sin,cos,sqrt,pi,exp,abs as av,minimum as mn,maximum as mx
start=time.time()
def log(*s):print(round(time.time()-start,2),*s,flush=True)
def arr(a):return np.asarray(a,dtype=float)
def v(*xyz):return np.stack(np.broadcast_arrays(*xyz),-1)
def length(x):return np.linalg.norm(x,axis=-1)
def unit(x):return x/mx(length(x),1.e-12)[...,None]
def sat(x):return np.clip(x,0,1)
def ease(x):x=sat(x);return (3-2*x)*x*x
def mix(a,b,k):return a+(b-a)*k
def lin(a,b,n):return np.linspace(a,b,n)
def circle(n):return np.arange(n)*(2*pi/n)
def sp(x,e):return np.sign(x)*av(x)**e
def interp(p,mono=False):
 p=arr(p)
 return (PchipInterpolator if mono else CubicSpline)(p[:,0],p[:,1] if p.shape[1]==2 else p[:,1:])
def curve(path,n,loop=False):
 p=arr(path)
 if loop:p=np.r_[p,p[:1]]
 d=np.r_[0,length(np.diff(p,axis=0)).cumsum()]
 return CubicSpline(d,p,bc_type='periodic' if loop else 'natural')(np.linspace(0,d[-1],n,endpoint=not loop))
def ellipse(a,b,n=128,e=1):
 t=circle(n)
 return v(a*sp(cos(t),e),b*sp(sin(t),e))
X,Y,Z=np.eye(3)
def frame(o,x=X,y=Y):
 x=unit(x);z=unit(np.cross(x,y));y=np.cross(z,x)
 return lambda a,b=0,c=0: arr(o)+v(a,b,c)@np.array([x,y,z])
def sub(f,x=0,y=0,z=0,rot=0):
 return lambda a,b=0,c=0:f(x+a*cos(rot)-b*sin(rot),y+a*sin(rot)+b*cos(rot),z+c)
def collection(name,parent):
 c=bpy.data.collections.new(name);parent.children.link(c);return c
def config():
 s=bpy.context.scene
 s.unit_settings.system='METRIC'
 s.render.engine='CYCLES'
 s.cycles.device='GPU';s.cycles.samples=96;s.cycles.use_denoising=True;s.cycles.denoiser='OPTIX'
 s.cycles.max_bounces=9;s.cycles.transparent_max_bounces=16
 p=bpy.context.preferences.addons['cycles'].preferences
 p.compute_device_type='OPTIX';p.refresh_devices()
 for d in p.devices:d.use=(d.type=='OPTIX')
 assert any(d.use for d in p.devices)
 log('GPU',[(d.name,d.type)for d in p.devices if d.use])
 bpy.context.preferences.filepaths.save_version=0
 s.render.resolution_x=2000;s.render.resolution_y=1125;s.render.resolution_percentage=100
 s.view_settings.look='AgX - Medium High Contrast'
 if not s.world:s.world=bpy.data.worlds.new('Pearl')
 s.world.color=(.37,.37,.37)
 return s
def obj(name,verts,faces,mat,smooth=True,uv=None,flip=False):
 m=bpy.data.meshes.new(name)
 points=arr(verts).reshape(-1,3)
 m.from_pydata((points*.001).tolist(),[],faces.tolist() if isinstance(faces,np.ndarray) else faces)
 m.materials.append(mat)
 if flip:m.flip_normals()
 if smooth:m.shade_smooth()
 m.update()
 if uv is not None or mat.get('tile'):
  uvs=m.uv_layers.new(name='UVMap')
  ix=np.empty(len(m.loops),np.int32);m.loops.foreach_get('vertex_index',ix)
  if uv is not None:coords=arr(uv).reshape(-1,2)[ix]
  else:
   # Use orthogonal grain projections at face scale on sculpted parts.
   normal=np.empty(len(m.polygons)*3,np.float32);m.polygons.foreach_get('normal',normal)
   counts=np.empty(len(m.polygons),np.int32);m.polygons.foreach_get('loop_total',counts)
   axes=np.repeat(np.argmax(av(normal.reshape(-1,3)),axis=1),counts)
   coords=np.column_stack([points[ix,(axes+1)%3],points[ix,(axes+2)%3]])/mat['tile']
  uvs.data.foreach_set('uv',coords.astype(np.float32).ravel())
 ob=bpy.data.objects.new(name,m);group.objects.link(ob)
 return ob
def grid(name,p,mat,wrap=False,closed=False,caps=False,flip=False,uv=None):
 p=arr(p);h,w=p.shape[:2];a=np.arange(h*w).reshape(h,w)
 if wrap:a=np.c_[a,a[:,:1]]
 if closed:a=np.r_[a,a[:1]]
 fs=np.stack([a[:-1,:-1],a[:-1,1:],a[1:,1:],a[1:,:-1]],axis=-1).reshape(-1,4)
 if caps:fs=fs.tolist()+[list(range(w-1,-1,-1)),list(range(w*h-w,w*h))]
 return obj(name,p,fs,mat,uv=uv,flip=flip)
def tube(name,path,r,mat,up=Z,n=12,loop=False):
 path=arr(path)
 t=unit(np.roll(path,-1,axis=0)-np.roll(path,1,axis=0) if loop else np.gradient(path,axis=0))
 u=unit(np.cross(t,up));b=np.cross(t,u)
 if length(u).min()<.9:raise ValueError((name,'singular frame'))
 a=circle(n)
 if isinstance(r,tuple):rx,ry=r
 else:rx=ry=r
 p=path[:,None,:]+u[:,None,:]*(cos(a)*np.asarray(rx).reshape(-1,1))[...,None]+b[:,None,:]*(sin(a)*np.asarray(ry).reshape(-1,1))[...,None]
 return grid(name,p,mat,True,loop,not loop)
def stitch(name,path,r=.64,pitch=5.05,mat=None,loop=False):
 p=arr(path)
 if loop:p=np.r_[p,p[:1]]
 d=np.r_[0,length(np.diff(p,axis=0)).cumsum()]
 count=max(2,round(d[-1]/pitch));step=d[-1]/count
 x=(np.arange(count)+.5)*step
 a,b=[np.array([np.interp(x+q*step,d,t) for t in p.T]).T for q in [-.406,.406]]
 t=unit(b-a)
 u=unit(np.cross(t,np.eye(3)[np.argmin(av(t),axis=1)]));w=np.cross(t,u)
 k=circle(7)
 pts=(a[:,None,:]+(b-a)[:,None,:]*arr([0,.11,.88,1])[None,:,None])[:,:,None,:]+(u[:,None,:]*cos(k)[:,None]+w[:,None,:]*sin(k)[:,None])[:,None,:,:]*r*arr([.48,1,1,.48])[None,:,None,None]
 ix=np.arange(count*4*len(k)).reshape(count,4,len(k))
 f=np.stack([ix[:,:-1],np.roll(ix[:,:-1],-1,axis=-1),np.roll(ix[:,1:],-1,axis=-1),ix[:,1:]],-1)
 obj(name,pts,f.reshape(-1,4),mat or thread)
def spin(name,f,profile,mat,n=96,ring=False):
 a=circle(n)
 return grid(name,[f(r*cos(a),r*sin(a),z)for r,z in profile],mat,True,ring,not ring)
def disk(name,f,r,h,mat,b=.6,n=80):
 b=min(r*.42,h*.44,b)
 spin(name,f,[(r-b,-h),(r,-h+b),(r,-b),(r-b*.08,-.57*b),(r-b*.36,-.19*b),(r-b,0),(r-1.12*b,0)],mat,n)
def hoop(name,f,R,r,mat,depth=0,n=96,k=12):
 a=circle(n);b=circle(k)
 grid(name,[f((R+r*cos(t))*cos(a),(R+r*cos(t))*sin(a),depth+r*sin(t))for t in b],mat,True,True)
def rect(w,h,r,n=10):
 r=min(w*.4999,h*.4999,r)
 return np.concatenate([v(np.sign(cos(t+.785))*(w/2-r)+r*cos(z),np.sign(sin(t+.785))*(h/2-r)+r*sin(z))for t in circle(4)for z in [lin(t,t+pi/2,n)]])
def block(name,f,w,h,d,rad,mat,b=1.5,n=9):
 b=min(d*.48,rad*.92,b)
 profile=[(b,-d),(.3*b,-d+.19*b),(0,-d+b),(0,-b),(.075*b,-.617*b),(.293*b,-.293*b),(.617*b,-.075*b),(b,0),(b*1.03,0)]
 return grid(name,[f(*rect(w-2*k,h-2*k,rad-k,n).T,z)for k,z in profile],mat,True,False,True)
def plate(name,f,poly,depth,mat,uvfn=None,bevel=0):
 poly=orient(poly,1)
 paths=[arr(q.coords)[:-1] for q in [poly.exterior,*poly.interiors]]
 seg=[];n=0
 for p in paths:
  idx=np.arange(len(p))+n;seg.extend(v(idx,np.roll(idx,-1)));n+=len(p)
 plan={'vertices':np.concatenate(paths),'segments':np.array(seg)}
 if poly.interiors:plan['holes']=[Polygon(q).representative_point().coords[0]for q in poly.interiors]
 tr=triangle.triangulate(plan,'pQ')
 xy=tr['vertices'];n=len(xy);faces=tr['triangles'].tolist()+(tr['triangles'][:,::-1]+n).tolist()
 faces.extend([[j,i,i+n,j+n]for i,j in seg])
 ob=obj(name,np.vstack([f(*xy.T,0),f(*xy.T,-depth)]),faces,mat,False,uv=None if uvfn is None else np.tile(uvfn(*xy.T),(2,1)))
 if bevel:
  m=ob.modifiers.new('Milled edge','BEVEL');m.width=bevel*.001;m.segments=4;m.use_clamp_overlap=False;m.harden_normals=True
 return ob
def plump(name,f,outline,depth,mat,edge=8,crown=5,center=None):
 # Concentric curves with a broad continuous highlight at the roll.
 p=arr(outline);c=p.mean(0) if center is None else arr(center)
 t=unit(np.roll(p,-1,0)-np.roll(p,1,0));inward=v(-t[:,1],t[:,0])
 edge=min(depth*.49,edge)
 if np.sum((c-p)*inward)<0:return plump(name,f,p[::-1],depth,mat,edge,crown,c)
 rings=[f(*q.T,z) for q,z in [(p+edge*inward,-depth),(p+edge*.24*inward,-depth+edge*.28),(p,-depth+edge),(p,-edge)]]
 for a in lin(.13,pi/2,9):
  q=p+edge*inward*(1-cos(a));rings.append(f(*q.T,edge*(sin(a)-1)))
 for a in lin(.05,.94,14):rings.append(f(*mix(q,c,a).T,crown*(1-(1-a)**2)))
 return grid(name,rings,mat,True,False,True)
def save(name):
 bpy.ops.object.select_all(action='DESELECT');bpy.context.view_layer.objects.active=None
 bpy.ops.outliner.orphans_purge(do_recursive=True)
 for screen in bpy.data.screens:
  for area in screen.areas:
   if area.type!='VIEW_3D':continue
   s=area.spaces.active;r=s.region_3d
   r.view_perspective='PERSP';r.view_location=Vector((0,0,.59));s.clip_start=.002
   if name=='car':r.view_rotation=Vector((-6,-4,-1.68)).to_track_quat('-Z','Y');r.view_distance=6.1
   else:r.view_rotation=Vector((3,2,-1.82)).to_track_quat('-Z','Y');r.view_distance=3.2
   s.shading.type='SOLID';s.shading.color_type='MATERIAL';s.overlay.show_overlays=False
 bpy.ops.file.pack_all()
 for i in bpy.data.images:
  if i.type!='IMAGE':continue
  assert i.packed_file,i.name
  clean='//Textures/'+i.name.replace(' | ','_').replace(' ','_')+'.png'
  i.filepath_raw=clean
  for p in i.packed_files:p.filepath=clean
 path=root/(name+'.blend')
 assert bpy.ops.wm.save_as_mainfile(filepath=str(path),compress=True,relative_remap=False)=={'FINISHED'}
 log('saved',path,len(scene.objects))
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=config()
scene.name='Toro Furia 6.0 | Cabin'
interior=collection('Interior',scene.collection)


"""Surface finish library for the Furia cockpit."""
cv2.setNumThreads(1)
def mat(name,c,m=0,r=.45,coat=0):
 a=bpy.data.materials.new('Cabin | '+name);a.use_nodes=True
 if np.isscalar(c):c=[c]*3
 a.diffuse_color=(*c,1);a.metallic=m;a.roughness=r
 p=a.node_tree.nodes['Principled BSDF']
 for k,z in [('Base Color',a.diffuse_color),('Metallic',m),('Roughness',r),('Coat Weight',coat),('Coat Roughness',.135)]:
  p.inputs[k].default_value=z
 return a
def texture(a,path,normal=False,amt=.5,tile=0):
 im=bpy.data.images.load(str(path),check_existing=True)
 if normal:im.colorspace_settings.name='Non-Color'
 im.pack()
 nt=a.node_tree;nd=nt.nodes;p=nd.get('Principled BSDF')
 tx=nd.new('ShaderNodeTexImage');tx.image=im
 if normal:
  tx.location=(-880,-220);n=nd.new('ShaderNodeNormalMap');n.location=(-485,-170)
  n.inputs['Strength'].default_value=amt
  nt.links.new(tx.outputs[0],n.inputs[1]);nt.links.new(n.outputs[0],p.inputs['Normal'])
 else:
  tx.location=(-830,395);nt.links.new(tx.outputs[0],p.inputs['Base Color'])
 if tile:a['tile']=tile
def normalmap(path,h,k):
 dy,dx=[np.roll(h,-1,axis=a)-np.roll(h,1,axis=a)for a in [0,1]]
 val=unit(v(-k*dx,k*dy,1))
 cv2.imwrite(str(path),np.uint8(127.5*(1+val[:,:,::-1])+.5))
grain=here/'Grain.png';weave=here/'Twill.png';weft=here/'Twill relief.png'
def tiles():
 n=1024;random=np.random.default_rng(590)
 y,x=np.mgrid[:n,:n]
 def noise(r):
  z=gaussian_filter(random.normal(0.,1.,(n,n)),r,mode='wrap');return z/z.std()
 if not grain.exists():
  def pebble(count):
   field=cKDTree(random.random((count,2))*n,boxsize=n)
   a,b=field.query(v(x+noise(5)*1.7+noise(15)*4,y+noise(6)*1.5+noise(17)*4),k=2)[0].transpose(2,0,1)
   return 1-exp(-((b-a)/3.1)**1.21)
  h=gaussian_filter(pebble(2100)*.98+pebble(5800)*.23,.83,mode='wrap')+noise(1.8)*.10+noise(.65)*.09+noise(8)*.17
  normalmap(grain,h,.56)
 if not weave.exists():
  a=x/32;b=y/32;over=(np.floor(a)-np.floor(b))%4<2
  t=np.where(over,a,b);strand=sin(pi*(t%1))**.62
  roll=np.where(over,(b-np.floor(a)+1)%4,(a-np.floor(b)-1)%4)
  crown=(.6+.4*sin(roll*pi/2))
  fibres=(.5+.28*cos(2*pi*7*t)+.2*sin(2*pi*11*t))
  height=strand*crown*(.8+fibres*.2)
  shade=15+np.where(over,43,16)*height*(.62+fibres*.56)+noise(.5)*1.3
  cv2.imwrite(str(weave),np.uint8(v(shade*.99,shade,shade*1.05)))
  normalmap(weft,height,1.1)
tiles()
hide=mat('Graphite nappa',(.029,.028,.029),0,.46)
saddle=mat('Anthracite seat hide',(.035,.033,.033),0,.452)
rim=mat('Satin steering hide',(.017,.016,.016),0,.38)
soft=mat('Black skiver',(.012,.011,.0115),0,.54)
for a,k in [(hide,.79),(saddle,.81),(rim,.63),(soft,.56)]:texture(a,grain,True,k,127)
carbon=mat('Lacquered 2x2 twill',.024,.28,.255,.62)
texture(carbon,weave,tile=63);texture(carbon,weft,True,.26)
velour=mat('Tufted black carpet',.008,0,.92)
suede=mat('Roof suede',.017,0,.88)
texture(velour,grain,True,1.8,68);texture(suede,grain,True,.75,53)
thread=mat('Mandarin lockstitch',(1,.168,.011),.03,.41)
cord=mat('Cognac binding',(.26,.057,.009),0,.49)
joint=mat('Welting',.004,0,.6)
black=mat('ABS',.013,.05,.36)
knob=mat('Soft touch',.019,.015,.43)
coal=mat('Rubber',.006,0,.58)
pitch=mat('Optical black',.0018,0,.73)
nickel=mat('Satin nickel',(.54,.505,.47),.92,.29)
bright=mat('Polished stainless',(.79,.731,.69),.98,.127)
chrome=mat('Bright chrome',(.57,.54,.52),.96,.19)
gun=mat('Titanium black',.067,.85,.245)
lac=mat('Piano black',.007,.36,.186,.24)
gold=mat('Gilt',(.9,.55,.159),.84,.22)
red=mat('Vermilion',(.89,.008,.002),.02,.3)
blue=mat('Cobalt',(.012,.22,.67),.02,.33)
white=mat('Warm ivory',(.858,.83,.769),.04,.43)
face=mat('Dial matt',.006,.02,.53)
mirror=mat('Silvered glass',(.78,.79,.795),1,.047)
def backlit(ma,c,k):
 p=ma.node_tree.nodes['Principled BSDF'];p.inputs['Emission Color'].default_value=(*c,1);p.inputs['Emission Strength'].default_value=k
backlit(white,[.84,.81,.75],.12);backlit(red,[1,.008,.001],.2)
def printmark(name,text,f,size,ma=white):
 font=bpy.data.curves.new(name,'FONT');font.align_x='CENTER';font.align_y='CENTER';font.body=text;font.size=size*.001;font.resolution_u=5
 temp=bpy.data.objects.new(name,font);group.objects.link(temp)
 me=bpy.data.meshes.new_from_object(temp.evaluated_get(bpy.context.evaluated_depsgraph_get()))
 bpy.data.objects.remove(temp,do_unlink=True)
 for pt in me.vertices:pt.co=f(*(arr(pt.co)*1000.))*.001
 points=arr([pt.co[:] for pt in me.vertices])*1000
 tris=np.array([t.vertices[:] for t in me.loop_triangles])
 a,b,c=points[tris].transpose(1,0,2)
 good=length(np.cross(b-a,c-a))>1.e-6
 idx,remap=np.unique(tris[good].ravel(),return_inverse=True)
 obj(name,points[idx],remap.reshape(-1,3),ma,False)
 bpy.data.meshes.remove(me)


"""Cross-car pad, binnacle, vents and instruments."""
group=collection('01 • Fascia',interior)
def crosscar():
 # Shoulder line, passenger eyebrow and instrument binnacle crown.
 y=lin(-791,791,221);k=av(y)/790
 e=ease((av(y)-683)/110)
 def hump(y):
  return 74*exp(-((y-365)/266)**4)
 roof=755-34*k**4-18*e+hump(y)
 lip=interp([[-791,562],[-765,610],[-709,662],[-594,698],[-444,698],[-214,674],[-95,680],[37,719],[142,768],[241,803],[375,817],[505,794],[622,740],[713,679],[764,600],[791,555]],True)(y)
 base=423+20*k**4+43*e
 back=478+48*e+10*k*k
 front=1111-171*k**2-32*e
 end=745-36*k*k-27*e
 section=[
 (back+3,base+50),(back+21,base+17),(back+65,base),(back+178,base+2),
 (mix(front-60,760,ease((k-.62)/.18)),base+48),(mix(front-4,854,ease((k-.62)/.18)),639-18*k**2),(front, end-26),(front-3,end-11),(front-13,end-4),
 (front-52,end),(mix(front,back,.32),mix(end,roof,.31)+8),
 (mix(front,back,.56),mix(end,roof,.61)+14),
 (mix(front,back,.73),mix(end,roof,.86)+11),
 (back+53,roof),(back+14,roof-6),(back-2,roof-22),
 (back-4,roof-47),(back+1,lip-36),(back+3,mix(lip,base,.57))]
 # Reverse perimeter to face out along sweep from right to left.
 section=np.array([v(x,y,z)for x,z in section])
 rows=CubicSpline(np.arange(len(section)+1),np.r_[section,section[:1]],bc_type='periodic')(np.arange(0,len(section),.2))
 grid('One piece stitched crash pad',rows.transpose(1,0,2),hide,True,caps=True,flip=True)
 # Saddle roll wraps down to the door tops. Its front edge traces the cowl seam.
 x=back-69+27*e-30*exp(-((y-369)/258)**4)
 pts=[(x+133,lip+1),(x+105,lip+19),(x+52,lip+20),(x+13,lip+13),(x+1,lip+5),(x,lip-6),(x+4,lip-15),(x+19,lip-24),(x+65,lip-48),(x+123,lip-59)]
 a=arr([v(i,y,j)for i,j in pts])
 rings=CubicSpline(np.arange(len(a)+1),np.r_[a,a[:1]],bc_type='periodic')(np.arange(0,len(a),.16))
 grid('Swept fascia • rolled crown',rings.transpose(1,0,2),hide,True,caps=True,flip=True)
 for dx,dz in [(-.54,1),(-.03,-6)]:
  stitch('Double needle • brow',v(x+dx,y,lip+dz),.8)
 tube('Brow • fold',v(x-.16,y,lip-2.3),1.18,soft,n=10)
 # Passenger pad.
 f=frame([444,-459,570],-Y,Z)
 path=curve([(-227,-52),(-212,6),(-171,42),(-86,68),(50,79),(154,67),(207,30),(219,-27),(204,-69),(159,-80),(18,-81),(-160,-82)],192,True)
 plump('Passenger • reveal',sub(f,z=-9),path*1.046,85,joint,12,5)
 plump('Passenger • glovebox',f,path,72,hide,21,16)
 end=curve([[432,-158,649],[438,-275,670],[440,-429,677],[446,-604,676],[453,-697,638],[455,-731,577],[467,-727,498],[480,-692,456]],128)
 # Knee rail follows the same curve as the passenger recess.
 g=frame((465,-458,550),-Y,Z)
 border=curve([(-295,-104),(-285,20),(-226,90),(-91,114),(37,129),(173,132),(249,103),(289,35),(282,-51),(247,-109),(155,-118),(-112,-123)],160,True)
 plump('Passenger • knee rail',g,border,116,hide,29,14)
 # Dashboard top demister grilles, set to follow the bowed top.
 for sign in [-1,1]:
  yy=sign*lin(42,670,101);kk=av(yy)/790
  xx=1111-171*kk**2-32*ease((av(yy)-683)/110)
  zz=745-36*kk**2-27*ease((av(yy)-683)/110)
  rise=755-34*kk**4+hump(yy)-zz
  for i in range(3):
   depth=90+10*i
   z=zz+1+(depth-52)*(rise*.31+8)/mx(68,(xx-480)*.32-52)
   tube('Demister • recessed slot',v(xx-depth,yy,z), (4,2.2),coal)
 for sign in (-1,1):
  g=frame((804,sign*61,760),X,Y)
  disk('Plenum • sensor seat',g,16,8,black);hoop('Plenum • rim',g,14,1,gun)
  disk('Plenum • sensor',sub(g,z=1),10,3,lac)
crosscar()
def dial(f,r,big):
 disk('Instrument cup',f,r+4,38,joint,2)
 disk('Black enamel',sub(f,z=2),r,3,face)
 spin('Gauge • turned bezel',f,[(r-3,1),(r-3,7),(r-2.5,8.8),(r-1,9.7),(r+.4,9.25),(r+1.5,8),(r+2,6),(r+2,-2)][::-1],chrome,96,True)
 hoop('Gauge • inner rehaut',f,r-3.35,.78,gun,6)
 for j,a in enumerate(lin(-2.37,2.37,33 if big else 11)):
  l=(9.7 if big else 6.6) if j%4==0 else (6 if j%2==0 else 4)
  if not big:l=5.3 if j%2==0 else 3.15
  q=sub(f,z=2.23,rot=a)
  block('Silkscreen index',sub(q,0,r-5-l/2),1.43 if j%4==0 else .92,l,.22,.29,white,.08,3)
 a=2.36
 q=sub(f,z=5,rot=a)
 plate('Crimson needle',q,Polygon([(-2.36,-2),(-1.92,10),(-.6,r-3),(.6,r-3),(1.92,10),(2.36,-2)]),1.35,red)
 disk('Needle • boss',sub(f,z=7.9),r*.133+1,6,knob,1.3,48)
 # Thin specular glass. An alpha shader remains portable in GLB.
 disk('Dial lens',sub(f,z=8.75),r-3.1,.38,lens,.09)
lens=mat('Instrument crystal',.008,.15,.26)
lens.node_tree.nodes['Principled BSDF'].inputs['Alpha'].default_value=.033
lens.surface_render_method='BLENDED'
def vent(f,r,roll):
 disk('Air register • socket',sub(f,z=-1),r+8,40,joint,4)
 spin('Air register • funnel',f,[(r-8,-5),(r-7,3),(r-6,9),(r-4,13),(r,13),(r+4,9),(r+6,-1),(r+6,-15)][::-1],black,92,True)
 hoop('Air register • polished lip',f,r,2.3,bright,12.5)
 disk('Air register • recess',sub(f,z=4),r-6,5,pitch)
 for i in [-2,-1,0,1,2]:
  u=i*.288*r;l=2*sqrt((r-6.2)**2-u*u)
  block('Register vane',sub(sub(f,rot=roll),u,0,10),2.95 if i==0 else 1.9,l,9, .89,gun if i==0 else knob,.6,4)
 block('Register • thumb tab',sub(sub(f,rot=roll),0,0,12),4.2,17,5,2,chrome,1.2)
def binnacle():
 g=frame((435,367,657),-Y,[.085,0,1])
 edge=curve([(-372,-67),(-362,0),(-278,82),(-144,131),(-16,148),(96,143),(213,111),(305,78),(414,30),(439,-22),(386,-41),(221,-43),(140,-70),(54,-84),(-137,-83),(-299,-105)],216,True)
 plump('Driver • knee bolster',sub(g,z=-24),curve([(-382,-64),(-335,37),(-176,93),(97,69),(204,-14),(239,-131),(228,-198),(165,-219),(-245,-218),(-341,-194)],160,True),129,hide,34,22)
 plump('Gauge binnacle • recess',g,edge,112,soft,13,8)
 plump('Gauge binnacle • liner',sub(g,z=9),edge*.968,26,black,8,4)
 arc=curve([(-369,-9),(-318,44),(-196,111),(-56,143),(45,145),(156,130),(294,83),(407,39)],156)
 # Top of the dash obscures part of the liner as on the master.
 tube('Cowl • shadow return',g(*arc.T,13),6,joint,up=X)
 for y,z,r in [(568,679,32),(455,699,58),(332,704,56),(230,703,31),(156,714,25)]:
  dial(sub(g,367-y,z-657,17),r,r>40)
 vent(sub(g,367-678,611-657,22),43,.41)
 vent(sub(g,367-151,637-657,21),37,0)
 disk('Tell tale',sub(g,-28,94,18),6.7,6,black)
 hoop('Tell tale • border',sub(g,-28,94,18),6.8,.65,gun)
 # Ski jump from outer vent into lower dash.
 stroke=curve([(-261,78),(-325,39),(-366,-17),(-365,-62),(-333,-96),(-284,-102),(-197,-89),(-146,-75)],148)
 tube('Eyebrow • rolled piping',g(*stroke.T,17), (9,8),hide,up=X,n=24)
 for dz in [-3,3]:
  stitch('Eyebrow • seam',g(stroke[:,0],stroke[:,1]+dz,24.8),.8)
binnacle()


"""Three spoke steering, column switchgear and the horn crest."""
group=collection('02 • Steering',interior)
def shield(f):
 data=cv2.imread(str(Path(__file__).resolve().parents[3] / 'engine/page/brands/toro-badge.webp'),cv2.IMREAD_UNCHANGED)
 file=here/'Toro_horn.png';cv2.imwrite(str(file),data)
 enamel=mat('Toro horn button',(.72,.455,.11),.26,.302,.16)
 texture(enamel,file)
 mask=data[:,:,3]
 p=max(cv2.findContours(np.uint8(mask>159),cv2.RETR_EXTERNAL,cv2.CHAIN_APPROX_SIMPLE)[0],key=cv2.contourArea)
 s=.151
 shape=Polygon((p.reshape(-1,2)-256)*[s,-s]).buffer(.22).buffer(-.39).simplify(.12)
 plate('Crest • gasket',sub(f,z=-1.65),shape.buffer(1.18),3.3,joint)
 plate('Crest • gold casting',f,shape.buffer(.24),3,gold)
 # A raised shield with stepped relief on the features of the supplied badge.
 outline=arr(orient(shape).exterior.coords)[:-1];j=np.arange(len(outline))
 mesh=triangle.triangulate({'vertices':outline,'segments':v(j,np.roll(j,-1))},'pqa0.082Q')
 x,y=mesh['vertices'].T
 h=cv2.cvtColor(data[:,:,:3],cv2.COLOR_BGR2GRAY)/255.
 embossed=gaussian_filter(ease((h-.18)/.4),2.9)*.46+gaussian_filter(h,1.18)*.245
 z=map_coordinates(embossed,(256-y/s,256+x/s),order=1)+.13+.83*exp(-((x/13)**2+((y+4)/14)**2))
 obj('Crest • Toro',f(x,y,z),mesh['triangles'],enamel,True,v(.5+x/(s*512),.5+y/(s*512)))
def steering():
 R=157;tilt=.323
 f=frame((132,370,660),-Y,(tilt,0,1))
 # Slight oval in section, flared palm rests and lobes at spoke roots.
 a=circle(368);k=circle(44)
 def radius(a):
  return 15.7+4.4*exp(-(sin(a)/.275)**4)+3.7*exp(-((cos(a))/.22)**4)*sat(-sin(a)*3)
 def grip(a,p):
  r=R+radius(a)*cos(p)
  return f(r*cos(a),r*sin(a),sin(p)*(radius(a)+1.9))
 grid('Wheel • hand formed leather rim',[grip(a,p)for p in k],rim,True,True)
 for theta in np.radians([46,134,234,306]):
  tube('Wheel • section joint',grip(theta,k),.68,joint,up=cos(theta)*Y+sin(theta)*Z,loop=True)
 for lo,hi in [(8,172),(188,255),(285,352)]:
  a=np.deg2rad(lin(lo,hi,360));l=R-radius(a)
  tube('Rim • welt',f(l*cos(a),l*sin(a),0),.63,coal,up=X)
  a=np.deg2rad(lin(lo,hi,440));l=R-radius(a)+.15
  tube('Rim • cross lacing',f(l*cos(a),l*sin(a),1.26*sin(a*141)),.67,thread,up=X,n=7)
 # Central clover casting and three soft leather bridges.
 edge=curve([(0,52),(44,41),(78,24),(111,19),(118,15),(117,-14),(111,-18),(87,-23),(65,-53),(39,-80),(27,-105),(21,-113),(0,-114),(-21,-113),(-27,-105),(-39,-80),(-65,-53),(-87,-23),(-111,-18),(-117,-14),(-118,15),(-111,19),(-78,24),(-44,41)],224,True)
 for theta in [0,pi,-pi/2]:
  g=sub(f,rot=theta)
  prof=interp([[72,18,15,-13],[96,20,15,-6],[116,21,16,-2],[129,23,17,0],[136,27,17,0],[142,35,16,0],[148,39,13,0],[155,35,9,0]],True)
  sec=[]
  for x in lin(72,155,54):
   w,d,z=prof(x)
   t=circle(56);sec.append(g(x,w*sp(cos(t),.71),z+d*sp(sin(t),.74)))
  grid('Wheel • padded junction',sec,rim,True,caps=True)
  tube('Junction • piping',g(116,21.1*sp(cos(t),.71),-2+16.1*sp(sin(t),.74)),.96,joint,up=cos(theta)*Y+sin(theta)*Z,loop=True)
 plump('Wheel • cast spider',sub(f,z=14),edge*1.02,51,lac,5,2)
 plump('Wheel • soft spoke inserts',sub(f,z=15),edge*.964,11,rim,4,1.9)
 tube('Wheel • bright perimeter',f(*edge.T,14),2.18,chrome,up=X,n=16,loop=True)
 spin('Horn • leather airbag',f,[(60,-41),(69,-20),(74,-1),(74.4,11),(73.5,16),(71,20),(68,22),(62,22.6),(60,21),(59,18.5),(58,21.5),(55,23.9),(48,25),(28,26.6),(11,27),(5,27)],hide,160)
 hoop('Horn • sunk part line',f,59.45,.89,joint,20.5)
 shield(sub(f,z=29))
 # Pressed horn symbol.
 tube('Horn • emboss',f(*arr([(-5,-44),(-3,-44),(-1,-45),(4,-45),(5,-43),(5,-48),(4,-47),(-1,-47),(-3,-46),(-5,-46)]).T,25.5),.49,soft,up=X,loop=True)
 spin('Column • gaiter',f,[(57,-374),(57,-121),(52,-106),(46,-97),(42,-62),(40,-56),(40,-28)],black)
 for z in [-89,-84,-79,-74,-69,-64,-59]:
  hoop('Column • convolutions',f,45-(z+89)*.1,2.2,coal,z)
 block('Column • cowl',sub(f,z=-105),161,108,253,39,knob,15)
 for s in [-1,1]:
  a=frame(f(s*63,2,-119),X,[0,0,s])
  # bent stalks are built in world space at the outboard ends
  path=f(s*arr([54,85,113,139]),arr([3,0,-3,-5]),arr([-135,-120,-107,-98]))
  tube('Stalk • lever',path,7.1,knob,up=Z,n=32)
  axis=unit(path[-1]-path[-2]);u=unit(np.cross(Z,axis))
  q=frame(path[-1],u,np.cross(axis,u))
  spin('Stalk • switch',q,[(7,-21),(11,-17),(13,-10),(13,10),(12,17),(9,20),(4,21)],black,56)
  for z in [-12,8,13]:hoop('Stalk • ring',q,12.45,.78,gun,z)
  label=frame(path[-1]-X*13,-Y,Z)
  printmark('Stalk • legends','0   I   II' if s==1 else 'L    R',label,4.3)
steering()


"""Transmission cover, slotted gate, ventilation controls and single-DIN radio."""
group=collection('03 • Centre stack',interior)
def tunnel():
 # Carbon tunnel cover with softly squared shoulders. UVs follow surface arc
 # length all the way around each shoulder.
 sections=interp([[-739,132,371],[-524,135,379],[-373,129,372],[-175,122,364],[-10,119,361],[97,119,361],[220,123,361],[298,130,358],[378,135,335],[504,140,333],[695,167,331]],True)
 def cross(x):
  w,z=sections(x)
  c=curve([[-w+6,193],[-w-2,228],[-w+1,z-59],[-w+10,z-21],[-w+26,z-5],[-w+46,z-1.6],[0,z],[w-46,z-1.6],[w-26,z-5],[w-10,z-21],[w-1,z-59],[w+2,228],[w-6,193]],137)
  return v(x,*c.T)
 def cover(x0,x1,name):
  xs=lin(x0,x1,135)
  pts=np.array([cross(x)for x in xs]);s=np.r_[0,length(np.diff(cross(127),axis=0)).cumsum()]
  grid(name,pts,carbon,False,False,False,True,uv=v(xs[:,None]/63,s[None,:]/63))
 cover(-739,-54,'Tunnel • rear cover')
 cover(-52,695,'Tunnel • selector cowl')
 tube('Tunnel • parting line',cross(-53),1.19,gun,up=X)
 for i in [-1,1]:
  for a,b in [(-737,-54),(-52,51)]:
   xs=lin(a,b,101);z=sections(xs)[:,1]
   tube('Tunnel • twin keyline',v(xs,i*3.4,z),.58,nickel)
 # Arm pad.
 g=frame((-375,0,385))
 plump('Tunnel • rear armrest',g,rect(475,214,51,20),37,rim,16,15)
 stitch('Armrest • border',g(*rect(447,185,38,24).T,-.24),.71,loop=True)
tunnel()
def gate():
 f=frame((124,0,377),-Y,X)
 disk('Gate • plinth',sub(f,z=-12),77,14,gun,2,128)
 hoop('Gate • foot',f,75.8,1.2,chrome,-12.4,128)
 disk('Gate • dark recess',sub(f,z=-10.8),74,4,pitch,.9,144)
 spin('Gate • stepped outer lip',f,[(71,-12.5),(74.7,-12.5),(75.4,-11.1),(75.5,-4),(74.8,-2.1),(74,-1.7),(73,-2.2),(72,-4.4)],bright,160,True)
 p=Point(0,0).buffer(73.8,quad_segs=76)
 slots=shapely.union_all([LineString([(-32.25,0),(32.25,0)]).buffer(8.6)]+[LineString([(y,-34),(y,34)]).buffer(6.9) for y in [-32.25,-10.75,10.75,32.25]]).buffer(2.8).buffer(-2.8).simplify(.09)
 p=p.difference(slots)
 bolts=ellipse(62,62,8)
 for a,b in bolts:p=p.difference(Point(a,b).buffer(5.2,quad_segs=14))
 # Machining rings on a turned selector face.
 finish=mat('Radially brushed selector',(.64,.6,.56),.86,.267)
 n=1024;t=lin(-80,80,n)
 radius=np.hypot(t[:,None],t[None,:])
 rng=np.random.default_rng(628)
 grain=194+np.interp(radius,lin(0,123,1050),rng.normal(0,5,1050))+sin(radius*3.1)*2
 file=here/'Radial.png';cv2.imwrite(str(file),np.uint8(v(grain*.966,grain*.983,grain)))
 texture(finish,file)
 plate('Gate • slotted H plate',f,p,9.5,finish,lambda x,y:v(.5+x/160,.5+y/160),.72)
 for i,(x,y) in enumerate(bolts):
  q=sub(f,x,y,-.67,i*2.38)
  spin('Gate • countersink',q,[(3.9,-6),(5.85,-6),(5.3,-1.5),(5,.21),(4.6,.19),(4.4,-1.2)],bright,48,True)
  disk('Gate • fastener',q,4.59,4,nickel,.84,48)
  for a in [0,pi/2]:
   block('Gate • cruciform',sub(q,z=.082+a*.01,rot=a),1.07,5.91,.2,.42,gun,.08,4)
 spin('Gearlever • shaft',f,[(6.1,-11),(6.45,-8),(6.45,35),(5.94,55),(5.83,83),(6.24,108),(6.6,115),(9.1,116.1),(10.7,117.1),(11.1,118.6),(10.9,120.4),(8.2,122)],bright,96)
 spin('Gearlever • ball',f,[(28*cos(a),146+28*sin(a))for a in lin(-1.19,1.566,84)],bright,144)
gate()
def radio(f):
 block('Stereo • DIN cage',f,226,62,62,8,black,3)
 block('Stereo • trim',sub(f,z=3),219,56,5,5,gun,1.6)
 block('Stereo • face',sub(f,z=4.5),216,53,4,4,knob,1)
 block('Stereo • window flange',sub(f,6,2,5),143,21,1.4,3,joint,.6)
 block('Stereo • display',sub(f,6,2,5.4),133,17,1,2,lac,.48)
 block('Stereo • disc slot',sub(f,0,18,5),161,2.8,2,1.1,pitch,.46)
 printmark('Disc • mark','COMPACT   DISC',sub(f,0,21.2,5.12),2.3,nickel)
 a=sub(f,-87,-3,12)
 disk('Stereo • volume collar',a,16,9,black,1);hoop('Stereo • volume ring',a,13.4,.87,chrome,1)
 disk('Stereo • volume knob',sub(a,z=4),12.6,7,knob,2)
 for x,y,caption in [(x,-18,t)for x,t in zip(lin(-61,94,9),['SRC','FM','1','2','3','4','5','6','AM'])]+[(93,18,'EJT'),(93,6,'+'),(93,-6,'–'),(-92,18,'PWR')]:
  q=sub(f,x,y,7.4)
  block('Stereo • key '+caption,q,16,8.4,4,3,black,1.7,6)
  printmark('Stereo • '+caption,caption,sub(q,z=.1),3.63)
def climate(f):
 block('HVAC • console',f,226,84,51,9,knob,4)
 block('HVAC • inset',sub(f,z=1),211,74,5,13,joint,2.4)
 block('HVAC • control face',sub(f,z=1.7),208,71,5,11,black,2.4)
 for i,x in enumerate([-66,0,66]):
  g=sub(f,x,0,3.13)
  disk('HVAC • dial base',g,30.8,3,pitch)
  disk('HVAC • dial',sub(g,z=.87),29.8,1.62,knob)
  disk('HVAC • seat',sub(g,z=3),19.6,4,joint)
  q=sub(g,z=9,rot=0 if i==0 else .737)
  disk('HVAC • rotary',q,18,11,black,2)
  block('HVAC • fin',sub(q,z=9),12,34.7,14,5.75,knob,4.45)
  block('HVAC • marker',sub(q,0,9,9.09),1.21,8.1,.32,.49,white,.13)
  if i==0:
   for k,a in enumerate(lin(-1.456,1.456,26)):
    block('HVAC • scale',sub(sub(g,rot=a),0,25.5,1.1),2.52,4.22,.34,.33,blue if k>12 else red,.1,3)
   for s in (-1,1):printmark('Temperature',('18' if s<0 else '30'),sub(g,s*19.6,-15.4,1.13),4.66)
  elif i==1:
   for j,a in enumerate(lin(2,-1.96,6)):
    printmark('Blower',str(j),sub(g,-24*sin(a),24*cos(a),1.14,a),5.46)
  else:
   for j,a in enumerate(lin(2.16,-2.16,5)):
    sym=sub(g,-24.4*sin(a),24.4*cos(a),1.15,a)
    if j<4:
     disk('Ventilation • head',sub(sym,-1.7,2.9),.816,.21,white,.07,14)
     tube('Ventilation • direction',sym(*arr([[-2.33,1.36],[-1,-.74],[1,-.74],[2,-2.53]]).T),.38,white,up=X,n=7)
     for ang in ([0,-1.47] if j==1 else [0 if j==0 else -1.47]):
      arrw=sub(sym,2,1.6,rot=ang)
      tube('Ventilation • arrow',arrw(*arr([[2,0],[-1,0],[-.04,.74],[-1.3,0],[0,-.74]]).T),.32,white,up=X,n=6)
    else:
     tube('Defrost • screen',sym(*arr([[-2.2,-2],[-3.6,1.5],[0,2.2],[3.6,1.5],[2.2,-2]]).T),.33,white,up=X,n=6,loop=True)
     for u in [-1,0,1]:tube('Defrost • heat',sym(u,arr([-3,.4])),.23,white,up=X,n=6)
def centre():
 f=frame((370,0,497),-Y,(.293,0,1))
 surround=curve([(-143,-207),(-150,-80),(-155,35),(-177,106),(-166,142),(-68,153),(59,153),(151,141),(165,93),(150,17),(143,-111),(137,-193),(103,-227),(-3,-229),(-92,-222)],200,True)
 plump('Stack • saddle',sub(f,z=-17),surround,204,hide,23,11)
 block('Stack • inner shadow',sub(f,0,9,-3),234,238,41,14,coal,5)
 # Rolled seam follows the right side of the binnacle onto the centre stack.
 gf=frame((411,-22,662),-Y,Z)
 outline=curve([(-167,-41),(-160,7),(-130,48),(-95,67),(-50,47),(45,22),(100,12),(133,8),(144,-10),(121,-44),(85,-50),(0,-50),(-98,-50),(-142,-53)],184,True)
 plump('Stack • fascia transition',gf,outline,78,hide,11,6)
 for sign in [-1,1]:
  points=[(122,-174,-14),(128,-76,-14),(132,13,-14),(140,74,-14),(152,110,-14)]
  if sign==1:
   points+=[(153,129,-9),(147,145,-2),(120,162,10),(65,178,24),(4,197,36),(-56,219,48),(-100,242,54),(-153,277,39)]
  else:
   points+=[(151,118,-17),(151,126,-24)]
  path=curve(points,226)
  path[:,0]*=sign
  pts=f(*path.T)
  tube('Stack • cushion',pts,(12.5,9.6),hide,up=X,n=32)
  tangent=unit(np.gradient(pts,axis=0))
  side=unit(np.cross(tangent,X))
  towards=unit(np.cross(tangent,side))
  tube('Stack • French seam',pts+9.34*towards,1.2,joint,up=X,n=10)
  for off in [-3.2,3.2]:
   stitch('Stack • lockstitch',pts+9.45*towards+off*side,.78)
 radio(sub(f,0,93,4.2))
 climate(sub(f,0,16,5))
 block('Stack • drawer',sub(f,0,-58,6),224,56,32,9,black,4)
 block('Stack • pull',sub(f,0,-57,9),216,46,11,8,knob,4)
 block('Stack • lower pad',sub(f,0,-131,6),208,81,57,13,hide,10)
centre()


"""Low backed shell seats with high shoulders and fitted head restraints."""
def seat(side):
 global group
 group=collection('04 • '+('Driver' if side>0 else 'Passenger'),interior)
 y=394*side
 def longitudinal(name,points,ma,ex=.72,stitched=False):
  # height stations set a varying cross section with separate seat pitch and rake
  func=interp(points,True)
  def pos(x,t):
   yy,z,w,h,roll=func(x).T
   dy=w*sp(cos(t),ex);dz=h*sp(sin(t),ex)
   return v(x,y+yy+cos(roll)*dy-sin(roll)*dz,z+cos(roll)*dz+sin(roll)*dy)
  xx=np.unique(np.r_[lin(points[0][0],points[-1][0],105),arr(points)[:,0]])
  grid(name,[pos(x,circle(84))for x in xx],ma,True,caps=True)
  if stitched:
   t=1.57+.16*stitched
   tube('Bolster • welt',pos(xx,t),1.02,soft,up=Z,n=10)
   for d in [-.036,.036]:
    stitch('Bolster • lockstitch',pos(xx,t+d),.79)
 def vertical(name,points,ma,ex=.7,seam=0):
  func=interp(points,True)
  def pos(z,t):
   xx,yy,w,h,roll=func(z).T
   dx=w*sp(cos(t),ex);dy=h*sp(sin(t),ex)
   return v(xx+cos(roll)*dx-sin(roll)*dy,y+yy+cos(roll)*dy+sin(roll)*dx,z)
  zz=np.unique(np.r_[lin(points[0][0],points[-1][0],122),arr(points)[:,0]])
  grid(name,[pos(z,circle(104)) for z in zz],ma,True,caps=True)
  if seam:
   t=seam*.358
   tube('Seat back • cord',pos(zz,t),1.17,soft,up=X)
   for d in [-.059,.059]:stitch('Seat back • twin seam',pos(zz,t+d),.77)
  return pos
 for s in [-1,1]:
  for z,w in [(209,34),(220,27)]:block('Slide rail',frame((-196,y+s*157,z)),502,w,13,5,gun,2)
  for x in [-409,12]:
   g=frame((x,y+s*156,222));disk('Slide • bolt',g,8,9,chrome,1,6)
 block('Squab • cradle',frame((-178,y,256)),540,436,41,36,black,13)
 longitudinal('Squab • leather base',[(-470,0,273,143,16,0),(-429,0,269,225,38,0),(-310,0,263,231,36,0),(-116,0,267,224,36,0),(59,0,276,218,43,0),(93,0,283,194,31,0),(107,0,296,166,10,0)],soft,.51)
 longitudinal('Squab • seat pan',[(-414,0,289,137,7,0),(-383,0,291,171,30,0),(-339,0,289,176,33,0),(-296,0,285,174,34,0),(-223,0,284,171,36,0),(-123,0,297,167,42,0),(-78,0,298,164,38,0),(-68,0,297,161,26,0)],saddle,.516)
 longitudinal('Squab • thigh roll',[(-80,0,300,153,22,0),(-68,0,305,162,37,0),(-35,0,310,164,40,0),(23,0,312,165,49,0),(72,0,311,165,45,0),(103,0,309,158,29,0),(111,0,310,130,8,0)],saddle,.571)
 for s in [-1,1]:
  longitudinal('Squab • raised bolster',[(x,s*dy,z,w,h,s*r)for x,dy,z,w,h,r in [(-446,171,305,9,21,0),(-416,185,308,49,53,-.04),(-330,192,330,61,97,-.13),(-231,194,347,59,112,-.18),(-127,192,339,53,103,-.18),(-3,192,324,47,77,-.19),(62,194,313,43,62,-.09),(96,193,300,36,41,-.05),(110,191,295,22,24,0),(114,190,292,8,7,0)]],saddle,.765,s)
 # shell and centre pad
 vertical('Backrest • shell',[(227,-408,0,15,150,0),(251,-418,0,50,219,0),(337,-446,0,61,236,0),(492,-491,0,57,222,0),(662,-540,0,53,231,0),(740,-563,0,51,229,0),(797,-582,0,43,192,0),(831,-591,0,35,142,0),(845,-595,0,12,108,0)],soft,.54)
 vertical('Backrest • lumbar',[(291,-383,0,29,129,0),(324,-377,0,52,164,0),(380,-391,0,56,161,0),(437,-414,0,54,151,0),(496,-440,0,54,144,0),(518,-454,0,44,135,0),(526,-463,0,19,109,0)],saddle,.565)
 vertical('Backrest • insert',[(507,-455,0,22,108,0),(521,-457,0,45,141,0),(552,-466,0,49,144,0),(662,-497,0,48,157,0),(746,-527,0,52,164,0),(786,-541,0,50,153,0),(810,-545,0,37,131,0),(817,-552,0,18,101,0)],saddle,.56)
 for s in [-1,1]:
  vertical('Backrest • rolled shoulder',[(z,x,s*dy,w,h,s*a) for z,x,dy,w,h,a in [(285,-389,182,19,37,0),(352,-384,186,73,59,.08),(434,-390,186,102,57,.23),(528,-424,180,101,53,.28),(608,-472,183,88,58,.25),(688,-505,192,87,63,.24),(727,-520,191,83,61,.16),(765,-534,181,79,54,.1),(806,-551,151,64,46,.04),(834,-562,116,36,26,.03),(841,-566,110,11,11,0)]],saddle,.79,s)
  g=frame((-416,y+s*239,300),X,-Z*s)
  disk('Recline • rosette',g,39,19,knob,4);hoop('Recline • moulding',g,29,1,gun)
  disk('Recline • cap',sub(g,z=4),25,6,black,2)
  disk('Headrest • post',frame((-550,y+s*76,837)),7.54,49,nickel)
 # E01 shows the wide, domed restraint with two dark longitudinal seams.
 profile=[(793,-534,-8*side,12,81,0),(799,-535,-8*side,36,109,0),(823,-540,-8*side,65,130,0),(866,-547,-8*side,75,138,0),(922,-563,-8*side,72,131,0),(957,-572,-8*side,59,118,0),(973,-576,-8*side,43,99,0),(981,-576,-8*side,22,77,0),(983,-576,-8*side,6,54,0)]
 pos=vertical('Headrest • pad',profile,saddle,.716)
 zz=lin(801,981,133)
 for s in [-1,1]:
  for a in [.42,1.09]:
   tube('Headrest • seam',pos(zz,s*a),1.08,soft,up=Y)
   stitch('Headrest • blind stitch',pos(zz,s*(a+.024)),.54,4.24,soft)
 g=frame((-274,y-side*248,408),X,Y)
 block('Buckle • socket',g,57,29,95,9,black,5)
 block('Buckle • release',sub(g,1,-side*4,1.8),45,14,8,4,red,1.2)
 block('Buckle • slot',sub(g,1,side*7,.46),37,4.3,3,1.9,pitch,.6)
 tube('Buckle • anchor',[(-309,y-side*226,236),(-273,y-side*247,333)],10,black,up=Y)
 # Recessed belt and D ring along the rear quarter.
 belt=curve([(-418,685,220),(-489,687,405),(-575,680,670),(-635,651,790),(-655,636,841),(-668,629,856),(-685,630,840),(-706,644,771),(-718,670,616)],110)
 belt[:,1]*=side
 grid('Retractor • webbing',[pt+v(np.zeros(4),0,0)+arr([[0,0,0],[1,0,0],[1,-43*side,0],[0,-43*side,0]])for pt in belt],suede,True,caps=True,flip=side>0)
 g=frame((-666,side*605,841),-side*Y,np.array([-.27,0,1]))
 tube('Belt • upper guide',g(*rect(76,32,10).T),5,black,up=X,loop=True)
 block('Belt • escutcheon',sub(g,0,0,-14),91,56,30,15,soft,7)
for side in (1,-1):seat(side)


"""Handed trimmed door cards. Armrests, latches, speakers and thresholds."""
def grille(f):
 disk('Woofer • basket',sub(f,z=-4),88,31,soft,5,128)
 disk('Woofer • baffle',sub(f,z=1),83,9,black,4,128)
 hoop('Woofer • bright mounting ring',f,79.5,2.33,chrome,1.9,132)
 disk('Woofer • cloth',sub(f,z=2),78.2,6,pitch,3)
 for sign in [-1,1]:
  rows=[]
  for y in lin(-77.2,77.2,95):
   x=lin(-sqrt(77.97**2-y*y),sqrt(77.97**2-y*y),18)
   a=circle(6);w=sign*.57
   rows.append(sub(f,rot=w)(x[:,None],y+.381*cos(a)[None,:],2.72+(1-(x[:,None]**2+y*y)/78**2)*3+.381*sin(a)[None,:]+sign*.15))
  i=np.arange(np.size(rows)//3).reshape(len(rows),18,6)
  faces=np.stack([i[:,:-1],np.roll(i[:,:-1],-1,axis=2),np.roll(i[:,1:],-1,axis=2),i[:,1:]],-1)
  obj('Woofer • woven grille',rows,faces.reshape(-1,4),gun if sign>0 else black)
def latch(f):
 plump('Release • recess',f,ellipse(59,30,88,.68),19,joint,5,1)
 block('Release • bezel',sub(f,z=5),109,51,8,19,chrome,3)
 block('Release • hollow',sub(f,z=5.58),98,43,5,16,pitch,2.39)
 block('Release • paddle',sub(f,-21,0,9),50,42,7,15,lac,3)
 block('Release • thumb',sub(f,-16,0,10),31,41,6,6,black,2.8)
 block('Release • break',sub(f,z=10.5),1.5,38,3,.7,gun,.56)
 disk('Release • lock eye',sub(f,51,0,5.64),2.26,5,red,.69,24)
def door(s):
 global group
 group=collection('05 • Door '+('L' if s>0 else 'R'),interior)
 # Bias the top of each card downwards toward the cowl.
 xs=lin(-458,763,186)
 def belt(x):return 743-.075*x-5*exp(-((x-510)/289)**2)
 def wall(x):
  z=belt(x);y=824-13*ease((x-100)/450)
  section=curve([(795,284),(799,342),(798,413),(820,463),(846,546),(y+12,z-45),(y,z-4),(y-7,z+1),(790,z+1),(774,z-6),(766,z-23),(764,z-76),(769,540),(768,421),(766,304),(774,281)],103,True)
  return v(x,s*section[:,0],section[:,1])
 grid('Door • moulded carrier',[wall(x)for x in xs],soft,True,caps=True,flip=s<0)
 f=frame((0,764*s,0),X*s,Z)
 def outline(path):return curve([[x*s,z]for x,z in path],204,True)
 p=outline([(-370,586),(-335,655),(-240,670),(101,638),(315,609),(386,588),(392,574),(373,558),(336,542),(244,482),(134,403),(6,364),(-248,357),(-338,408)])
 plump('Door • inset reveal',sub(f,z=12),p*arr([1.026,1.04])-[0,20],29,joint,8,2)
 plump('Door • padded surround',sub(f,z=19),p,26,saddle,8,11)
 p=outline([(-333,572),(-275,591),(-157,594),(67,581),(137,578),(169,562),(141,542),(51,523),(-200,438),(-256,432),(-300,471)])
 plump('Door • pull pocket',sub(f,z=32),p,20,soft,5,3)
 # Lifted handle swoops from the rear of the panel to the chrome release.
 section=interp([[-329,447,17,8,12],[-282,435,42,35,34],[-184,434,62,41,39],[-58,459,68,40,42],[30,491,66,36,41],[103,509,52,29,35],[152,534,35,18,23],[176,545,26,6,8]],True)
 x=lin(-329,176,112)
 def pull(x,t):
  z,y,w,h=section(x).T
  return v(x,(764-y-w*sp(cos(t),.785))*s,z+h*sp(sin(t),.74))
 grid('Door • sweeping pull',[pull(a,circle(68))for a in x],hide,True,caps=True,flip=s>0)
 tube('Pull • fold',pull(x,.341),1.04,joint)
 for t in [.267,.419]:stitch('Pull • saddle seam',pull(x,t),.76)
 g=sub(f,205*s,565,42,rot=-.059*s)
 latch(g)
 grille(sub(f,377*s,433,19))
 for x0,x1,y0 in [(-416,495,780)]:
  x=lin(x0,x1,202)
  for dy in [0,6]:
   stitch('Door • topstitch',v(x,s*(y0+dy),belt(x)+.17+dy*.29),.8)
  tube('Door • welt',v(x,s*(y0+3),belt(x)+1.),.95,joint)
 # Carbon sill and recessed carpet kick panel.
 block('Threshold • inner sill',frame((-12,s*711,292)),1412,144,108,28,soft,16)
 block('Threshold • entry strip',frame((40,s*741,296)),1180,112,21,29,carbon,7.5)
 block('Threshold • pinstripe',frame((40,s*693,296.2)),1101,1.58,3,.72,chrome,.55)
 block('Threshold • scuff guard',frame((21,s*647,262)),1451,49,71,12,velour,9.5)
for sign in (1,-1):door(sign)


"""Carpet tub, pedals, rear trim and canopy lining."""
group=collection('06 • Footwells',interior)
block('Tub • carpet',frame((0,0,196)),1510,1485,25,34,velour,8)
block('Tub • front bulkhead',frame((740,0,654)),73,1515,470,28,velour,17)
block('Tub • forward tunnel',frame((561,0,421)),390,268,240,34,soft,19)
for s in [-1,1]:
 block('Tub • footwell side',frame((629,709*s,483)),229,134,304,38,velour,18)
 block('Tub • side wall',frame((13,728*s,326)),1391,91,140,19,velour,11)
 matplane=frame((0,0,204))
 # Heel pad narrows around the accelerator.
 points=[(-127,159),(-147,246),(-144,556),(-85,589),(394,595),(578,574),(602,529),(601,284),(585,262),(541,252),(530,205),(514,174),(442,154),(243,150)]
 if s==-1:points=[(-127,159),(-147,246),(-144,556),(-85,589),(394,595),(578,574),(602,529),(601,212),(563,169),(212,149)]
 outline=curve([(x,s*y) for x,y in points],224,True)
 plate('Carpet • tailored mat',matplane,Polygon(outline),9,velour)
 tube('Mat • binding',matplane(*outline.T),2.96,cord,loop=True)
 stitch('Mat • thread',matplane(*outline.T,2.76),.55,4.87,thread,True)
def pedals():
 for i,y in enumerate([532,393,253]):
  narrow=i==2
  f=frame((586 if narrow else 555,y,296 if narrow else 329),-Y,(.35,0,1))
  w,h=(46,148) if narrow else (55,90)
  stem=f(0,0,-23)
  tube('Pedal • lever',[stem,stem+[49,0,23],stem+[109,0,90],stem+[152,0,175]],(14,9),gun,up=Y,n=16)
  block('Pedal • backing',sub(f,z=-4),w+3,h+2,18,10,coal,4)
  block('Pedal • alloy plate',f,w,h,7,8,nickel,1.8)
  if narrow:
   for x in lin(-16,16,5):block('Throttle • rubber strip',sub(f,x,0,1.35),4.35,h-10,3,2,coal,1.)
  else:
   area=Polygon(rect(w-10,h-10,6))
   for j in [-45,-23,-1,21,43]:
    path=LineString([(-54,j-54),(54,j+54)]).intersection(area.buffer(-3.7))
    if not path.is_empty:plate('Pedal • tread',sub(f,z=1.38),path.buffer(3.64,quad_segs=8),2.4,coal,bevel=.57)
pedals()
group=collection('05 • Rear compartment',interior)
block('Bulkhead • carpeted lower panel',frame((-742,0,759)),93,1427,583,42,velour,24)
block('Bulkhead • upper pad',frame((-748,0,863)),107,1255,184,41,soft,31)
block('Bulkhead • shelf',frame((-807,0,908)),171,1013,132,32,soft,24)
block('Rear parcel recess',frame((-788,0,909)),113,900,17,23,suede,7)
for s in [-1,1]:
 block('Quarter trim • lower shell',frame((-609,705*s,779)),332,102,587,46,soft,21)
 block('Quarter trim • rail',frame((-596,744*s,777)),304,155,312,48,hide,22)
 # Rear glass reveal and inside of the sail panel.
 points=[(-790,492,899),(-774,496,928),(-720,509,974),(-662,492,998),(-581,511,1037),(-434,516,1038)]
 foot=[(-787,488,824),(-758,524,805),(-736,582,782),(-722,666,739),(-696,702,709),(-616,732,707)]
 a,b=curve(points,93),curve(foot,93)
 rows=[mix(a,b,h)*[1,s,1]for h in lin(0,1,36)]
 grid('Quarter trim • sail liner',rows,suede,flip=s>0)
 tube('Quarter trim • sail edge',arr(rows)[:,-1],(19,13),soft,up=X,n=24)
 block('Quarter trim • shoulder support',frame((-703,593*s,856)),101,156,251,23,soft,15)
group=collection('06 • Roof trim',interior)
def rooftrim():
 x=lin(-731,245,138);y=lin(-553,553,129)
 arch=interp([[-773,1074],[-628,1086],[-444,1094],[-140,1105],[46,1100],[212,1083],[271,1076]],True)
 def lining(x,y):return v(x-.000115*y*y*ease((x-89)/162),y,arch(x)-24-12.5*(y/520)**2-8.5*(y/520)**6)
 pts=lining(x[None,:],y[:,None])
 grid('Roof • bowed headlining',pts,suede,flip=True)
 tube('Roof • header',pts[:,-1]-[0,0,7],(24,12),hide,up=Z,n=24)
 tube('Roof • backlight surround',pts[:,0]-[0,0,7],(18,12),soft,up=Z,n=24)
 for s in [-1,1]:
  x=lin(-725,230,160);y=(552+9*ease((-x-320)/353)+12*ease((x-60)/216))*s
  path=lining(x,y)-[0,0,10]
  tube('Roof • rail',path,(24,16),soft,n=32)
  a=curve([[138,552,1032],[224,564,1022],[349,607,965],[505,663,893],[692,732,803],[799,772,755],[879,799,692]],118)*[1,s,1]
  tube('A pillar • inner trim',a,(33,21),hide,n=44)
  tube('A pillar • bead',a-[0,12*s,18.3],1.8,soft,n=12)
  stitch('A pillar • piping',a-[0,15*s,18.7],.7)
  path=curve([[-406,824,736],[-402,791,792],[-394,698,882],[-374,605,972],[-364,553,1029]],90)*[1,s,1]
  tube('B pillar • packing',path,(14,17),black,up=X,n=24)
  g=frame((141,313*s,1030),-X,Y)
  block('Visor • padded blade',g,129,383,16,15,soft,6)
  block('Visor • hinge',sub(g,-32,-146*s,5),42,65,15,13,black,6)
 # Manually adjustable day/night mirror
 block('Header • dome panel',frame((182,0,1027),-X,Y),141,218,27,36,black,11)
 block('Header • diffuser',frame((152,0,1025),-X,Y),51,132,6,11,knob,2.4)
 tube('Mirror • cantilever',[[213,0,1030],[223,0,1010],[251,0,994],[267,0,957],[253,0,945]],12,black,up=Y,n=36)
 g=frame((229,0,949),-Y,(.066,0,1))
 p=rect(202,57,13,16);p[:,1]+=np.sign(p[:,1])*2.4*(1.-(p[:,0]/101)**2);p[:,0]*=1-.00132*p[:,1]
 plump('Mirror • case',g,p*1.045,42,black,7,1)
 plate('Mirror • silvered face',sub(g,z=2),Polygon(p*.962),2.5,mirror)
 tube('Mirror • seal',g(*p.T,1.5),2.34,lac,up=X,n=12,loop=True)
 block('Mirror • dip lever',sub(g,0,-32,-9),18,14,21,5,black,3)
rooftrim()

bpy.context.view_layer.update()
save('interior')

"""Append, mount and export without resaving either supplied assembly."""
def append(file,names):
 with bpy.data.libraries.load(str(root/(file+'.blend')),link=False) as (available,loaded):
  assert set(names)<=set(available.collections)
  loaded.collections=names
 return loaded.collections
def assemble():
 ext,=append('exterior',['Exterior'])
 scene.collection.children.link(ext)
 mounts=collection('Wheels',scene.collection)
 axles=append('wheel_unit',['Wheel_Front','Wheel_Rear'])
 for a,src in enumerate(axles):
  designation=['Front','Rear'][a]
  x,y,z=[(1.165,.805,.311),(-1.485,.835,.329)][a]
  for s,hand in [(1,'L'),(-1,'R')]:
   c=collection(designation+' '+hand,mounts)
   copies={o:o.copy() for o in src.objects}
   for o,t in copies.items():
    t.name=hand+' • '+o.name;c.objects.link(t)
    if o.parent:t.parent=copies[o.parent]
    else:
     t.location=(x,s*y,z);t.scale.y=s
     t.empty_display_size=.12
    if o.type=='EMPTY':t.empty_display_size=.076
    # The symmetric enamel cap is clocked outwards to keep both wordmarks legible.
    if s<0 and 'Cap • Toro' in o.name:t.scale.x*=-1
 scene.name='Toro Furia 6.0'
 bpy.context.view_layer.update()
 assert set(c.name for c in scene.collection.children)=={'Exterior','Interior','Wheels'}
 assert all(ob.type in {'MESH','EMPTY'} for ob in scene.objects)
 assert len(mounts.all_objects)==100
 log('assembled',len(scene.objects))

assemble()
save('car')

out=root/'car.glb'
# Keep the wheel builder's constant PBR fallback for non-portable shader nodes.
changed=[]
for m in {s.material for o in bpy.data.collections['Wheels'].all_objects if o.type=='MESH' for s in o.material_slots}:
 if not m or not m.use_nodes:continue
 tree=m.node_tree;p=tree.nodes.get('Principled BSDF')
 for socket in ('Base Color','Normal'):
  for link in list(p.inputs[socket].links):
   if link.from_node.type=='TEX_IMAGE':continue
   changed.append((tree,link.from_socket,link.to_socket));tree.links.remove(link)
for ob in [*bpy.data.collections["Interior"].all_objects,*bpy.data.collections["Wheels"].all_objects]:
 if ob.type=="MESH" and ob.data.uv_layers and any(len(p.vertices)>4 for p in ob.data.polygons):
  m=ob.modifiers.new("Triangulate caps","TRIANGULATE");m.min_vertices=5;m.keep_custom_normals=True
args=dict(filepath=str(out),export_format='GLB',check_existing=False,
 export_yup=True,export_apply=True,export_normals=True,export_texcoords=True,export_tangents=True,
 export_cameras=False,export_lights=False,export_animations=False,export_skins=False,
 export_morph=False,export_materials='EXPORT',export_image_format='AUTO',
 export_hierarchy_full_collections=True,export_extras=False)
assert bpy.ops.export_scene.gltf(**args)=={'FINISHED'}
for tree,src,dst in changed:tree.links.new(src,dst)
"""Remove the scene wrapper and omit unused vertex channels from glTF.
Dense accessors and embedded PNGs only, no animations or skinning.
"""
def finish(path):
 buf=path.read_bytes()
 n=struct.unpack_from('<I',buf,12)[0];g=json.loads(buf[20:20+n]);raw=memoryview(buf)[28+n:]
 scene=g['scenes'][g['scene']]
 if len(scene['nodes'])==1 and scene['nodes'][0]==len(g['nodes'])-1 and g['nodes'][-1].get('name')=='Scene Collection':
  scene['nodes']=g['nodes'].pop()['children']
 refs=[]
 for m in g['meshes']:
  for p in m['primitives']:
   ma=g['materials'][p['material']]
   a=p['attributes']
   if 'normalTexture' not in ma and 'clearcoatNormalTexture' not in json.dumps(ma):a.pop('TANGENT',None)
   if 'Texture' not in json.dumps(ma):a.pop('TEXCOORD_0',None)
   refs.append((p,'indices'))
   refs.extend((a,k)for k in a)
 def keep(items,keys):
  ids=sorted({obj[key]for obj,key in keys})
  mapping={k:i for i,k in enumerate(ids)}
  for obj,key in keys:obj[key]=mapping[obj[key]]
  return [items[j]for j in ids]
 g['accessors']=keep(g['accessors'],refs)
 g['bufferViews']=keep(g['bufferViews'],[(a,'bufferView')for a in g['accessors']+g['images']])
 binary=bytearray()
 for b in g['bufferViews']:
  a=b.get('byteOffset',0);b['byteOffset']=len(binary)
  binary.extend(raw[a:a+b['byteLength']]);binary.extend(bytes(-len(binary)%4))
 g['buffers'][0]['byteLength']=len(binary)
 doc=json.dumps(g,separators=(',',':'),ensure_ascii=False).encode()
 doc+=b' '*(-len(doc)%4)
 with path.open('wb') as f:
  f.write(struct.pack('<4sIII4s',b'glTF',2,28+len(doc)+len(binary),len(doc),b'JSON'))
  f.write(doc);f.write(struct.pack('<I4s',len(binary),b'BIN\x00'));f.write(binary)
finish(out)
with open(out,'rb')as fp:
 magic,ver,size,n,kind=struct.unpack('<5I',fp.read(20));doc=json.loads(fp.read(n))
assert magic==0x46546c67 and size==out.stat().st_size
names=[doc['nodes'][i].get('name')for i in doc['scenes'][doc['scene']]['nodes']]
log('GLB',names,len(doc['meshes']),len(doc['images']))
assert set(names)=={'Exterior','Interior','Wheels'}
assert all('uri' not in im for im in doc['images'])
assert all(m.get('alphaMode')=='BLEND'for m in doc['materials']if m['name'].startswith(('Glass |','Optics | clear','Optics | boro')))
