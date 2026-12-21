"""Printed stock for the 1051 car. All illustrations and type laid out at scale."""
from PIL import Image,ImageDraw,ImageFont
import numpy as np, math, sys
from pathlib import Path
OUTPUT = Path(sys.argv[1]).expanduser().resolve() / 'cabin'
OUTPUT.mkdir(parents=True, exist_ok=True)
rng=np.random.default_rng(1051)
sin,cos,pi=math.sin,math.cos,math.pi
def new(w,h,bg):
    global im,d
    im=Image.new('RGB',(w,h),bg);d=ImageDraw.Draw(im)
def save(key,noise=2.3):
    a=np.array(im).astype(np.float32)
    a+=rng.normal(0,noise,a.shape[:2])[:,:,None]
    Image.fromarray(np.clip(a,0,255).astype('uint8')).save(OUTPUT / (key+'.png'))
def font(s,serif=False,it=False):
    return ImageFont.truetype('/usr/share/fonts/liberation/Liberation'+('Serif' if serif else 'Sans')+'-Bold'+('Italic' if it else '')+'.ttf',s)
def label(x,y,w,h,t,c,serif=False,it=False):
    f=font(round(h*2.3),serif,it)
    i=Image.new('L',(int(f.getlength(t))+200,round(h*4)))
    ImageDraw.Draw(i).text((70,0),t,255,font=f)
    i=i.crop(i.getbbox()).resize((int(w),int(h)),Image.Resampling.LANCZOS)
    im.paste(c,(int(x-w/2),int(y-h/2),int(x-w/2)+int(w),int(y-h/2)+int(h)),i)
def disc(x,y,r,c):d.ellipse((x-r,y-r,x+r,y+r),c)
def seg(ps,c,z):d.line(ps,fill=c,width=z,joint='curve')
def rect(x,y,w,h,c):d.rectangle((x,y,x+w,y+h),c)
def poly(ps,c):d.polygon(ps,fill=c)
ink='#242228'; scarlet='#9B3525'; paper='#F8E7BE'
for i,(name,unit) in enumerate([('SPEED','M.P.H.'),('LINE','VOLTS'),('BRAKE','AMPS')]):
    new(768,768,'#E3CDA3')
    for r,w in ((352,5),(343,2),(281,2)):
        d.ellipse((384-r,384-r,384+r,384+r),outline=ink,width=w)
    def pt(t,r):return 384+r*sin(t),384-r*cos(t)
    for j in range(61):
        t=(j-30)*pi/45
        c=scarlet if j>48 else ink
        seg([pt(t,335),pt(t,281 if j%5==0 else 306)],c,8 if j%5==0 else 4)
        if j%10==0:
            s=str([j,j*15,j*5][i])
            label(*pt(t,234),40*len(s),54,s,c)
    label(384,260,124,26,'M.S.RY.',ink,True)
    label(384,501,138,28,name,ink)
    label(384,559,168,40,unit,ink,True)
    label(384,645,110,14,'S. F.   CALIF.',ink)
    for x in (219,549):
        disc(x,524,10,ink);seg([(x-7,528),(x+7,520)],paper,3)
    save('meter%d'%i,4)
for key,w,h,title,sub,bg,c in [
 ('number',1152,384,'1051','MUNICIPAL  RAILWAY','#233630','#F8CF85'),
 ('warning',1152,240,'W A T C H   Y O U R   S T E P','',scarlet,'#FFF1CD'),
 ('exit',864,204,'E X I T   O N L Y','',scarlet,paper),
 ('transfer',924,352,'PAY AS YOU ENTER','PLEASE  HAVE  EXACT  FARE','#233731',paper),
 ('cash',660,232,'F A R E S','COINS  AND  TOKENS','#25242A','#FACD80'),
 ('support',928,240,'PULL  CORD  TO  SIGNAL  STOP','',paper,'#5A3428'),
 ('switch',1472,384,'','',ink,paper),('key',1024,256,'','',ink,paper),
 ('logo',768,768,'','',scarlet,paper),('selector',1160,360,'','',ink,paper),
 ('signal',960,210,'S T O P   R E Q U E S T E D','', '#381913','#F2B55F')]:
    new(w,h,bg)
    if key=='logo':
        for r,c0 in ((373,paper),(355,scarlet),(333,paper),(327,scarlet)):disc(384,384,r,c0)
        label(384,392,560,215,'MUNI',paper,True,True)
        label(384,203,280,43,'S A N   F R A N C I S C O',paper)
        label(384,579,267,51,'1 9 1 2',paper,True)
        for j in (-1,1):
            seg([(254,384+j*149),(514,384+j*149)],paper,5)
    elif key in ('switch','key','selector'):
        words={'switch':['HEAD','DOME','PILOT','HEAT','FAN','BELL'],'key':['REVERSE','NEUTRAL','FORWARD'],'selector':['ENTRY','BOTH','EXIT','LOCK']}[key]
        for j,s in enumerate(words):
            label((j+.5)*w/len(words),h*.20 if key=='switch' else h*.5,min(38*len(s),w/len(words)*.78),h*.14 if key=='switch' else h*.29,s,c)
        if key=='switch':
            for j,s in enumerate(['DIM','OFF','OFF','LOW','OFF','OFF']):label((j+.5)*w/6,339,28*len(s),37,s,c)
    else:
        d.rounded_rectangle((14,14,w-15,h-15),radius=15,outline=c,width=5)
        if sub:
            label(w/2,h*.365,w*(.47 if key=='number' else .79),h*.41,title,c,key in ('cash','number'))
            label(w/2,h*.772,w*.745,h*.136,sub,c)
        else:label(w/2,h*.51,w*.837,h*.435,title,c)
    save(key)
# Travel cards | hand-laid, four-ink panoramas
cream='#FFE7B5'; ochre='#EDB04B'; rust='#BE4B32'; blue='#244054'; green='#2A6358'; lake='#6EACAA'
for i in range(5):
    base=[blue,cream,green,rust,'#F5D693'][i]
    new(1536,448,base)
    if i==0:
        disc(304,199,169,ochre)
        for j in range(9):rect(24,255+j*15,680,3,blue)
        poly([(0,355),(0,196),(146,212),(355,329),(590,277),(726,344)],lake)
        rect(0,342,717,106,blue)
        for j in range(4):rect(115+j*53,357+j*13,279-j*63,5,cream)
        for x in (143,516):
            rect(x-15,75,30,304,rust);rect(x-15,74,7,300,'#E89460')
            for y in range(84,244,21):rect(x-7,y,14,13,blue)
        for x0,x1 in [(-231,143),(143,516),(516,890)]:
            for x in range(x0,x1):
                y=241-165*((x-x0-187)/187)**2
                disc(x,y,3,rust)
                if x%18==0:rect(x,y,2,257-y,rust)
        rect(0,251,733,16,rust)
        label(1090,117,571,55,'C R O S S   T H E',ochre)
        label(1088,229,731,121,'Golden Gate',cream,True,True)
        label(1095,351,554,36,'S A N    F R A N C I S C O',lake)
    if i==1:
        label(534,86,561,50,'T O   T H E   W A T E R F R O N T',blue)
        label(523,211,899,138,'Ferry Building',rust,True,True)
        label(516,353,706,43,'MARKET  STREET    •    THE  EMBARCADERO',blue)
        disc(1228,210,180,ochre)
        rect(993,286,620,110,lake)
        for y in (310,320,340,364):rect(1008,y,430,3,cream)
        poly([(1040,288),(1478,288),(1408,339),(1110,339)],blue)
        rect(1098,233,305,54,cream);rect(1131,201,229,32,blue)
        rect(1212,117,55,89,rust);rect(1212,115,55,18,blue)
        for x in range(1112,1395,30):disc(x,254,9,blue)
        for j in range(4):disc(1295+39*j,106-13*j,15+7*j,cream)
    if i==2:
        for x in range(42,710,125):
            poly([(x-60,367),(x+12,93),(x+244,369)],lake)
        disc(391,177,138,ochre)
        for x in range(23,716,95):
            for j in range(3):poly([(x-97,406-j*64),(x+1,220-j*64+int(55*cos(x))),(x+92,406-j*64)],blue)
        for j in range(3):rect(35,376+j*13,628,4,lake)
        label(1106,91,454,39,'T A K E   A   D A Y   A T',ochre)
        label(1105,190,756,109,'Golden Gate',cream,True)
        label(1109,327,507,106,'P A R K',cream)
    if i==3:
        label(525,97,511,53,'B Y   S T R E E T C A R   T O',cream)
        label(510,233,871,145,'Ocean Beach',cream,True,True)
        label(513,366,651,43,'S U N   •   S A N D   •   S U R F',ochre)
        disc(1242,219,182,ochre)
        for x in range(1040,1505,111):
            poly([(x,234),(x+31,69+x%97),(x+41,234)],cream)
            poly([(x+49,232),(x+36,108+x%97),(x+90,232)],cream)
            poly([(x-16,238),(x+103,238),(x+60,268),(x,268)],blue)
        for j in range(4):
            for x in range(1020,1480,61):d.pieslice((x,229+j*30,x+81,301+j*30),0,180,[lake,blue,cream,lake][j])
    if i==4:
        disc(222,221,146,rust);label(214,221,135,184,'F',cream)
        label(915,99,941,79,'MARKET & WHARVES',blue)
        seg([(443,218),(1145,218),(1226,289),(1428,289)],rust,16)
        for j,(x,y,word) in enumerate([(443,218,'CASTRO'),(652,218,'VAN NESS'),(872,218,'POWELL'),(1090,218,'FERRY'),(1417,289,'WHARVES')]):
            disc(x,y,22,blue);disc(x,y,12,cream);label(x,y+71,17*len(word),22,word,blue)
        label(774,367,643,31,'S A N   F R A N C I S C O    •    M U N I C I P A L   R A I L W A Y',blue)
    d.rectangle((12,12,1522,434),outline=cream if i in (0,2,3) else rust,width=6)
    save('card%d'%i,4.1)
# Quarter-sawn oak, periodic at UV seams
size=1024
def field(x,y):
    a=rng.normal(0,1,(y,x))
    a=np.tile(a,(3,3)).astype('float32')
    return np.asarray(Image.fromarray(a).resize((size*3,size*3),Image.Resampling.BICUBIC))[size:2*size,size:2*size]
v,u=np.mgrid[:size,:size]/size
q=v+.008*field(3,7)+.005*field(2,18)+.006*np.cos(2*pi*u)
f=(q*42)%1
grain=field(7,401)*5+field(4,90)*6+field(17,789)*9+field(96,670)*5+field(500,824)*5
grain+=np.cos(2*pi*f)*3-16*np.exp(-160*(f-.7)**2)
oak=np.array([149,77,32])+grain[:,:,None]*np.array([1,.79,.43])
Image.fromarray(np.clip(oak,0,255).astype('uint8')).save(OUTPUT / 'oak.png')
# Embossed hide. Generate a seamless normal from a field of irregular cells.
p=rng.random((96,96,2))
a=np.zeros(u.shape)+4;b=a.copy()
xx=u*96+.39*field(30,30)+.095*field(169,198)
yy=v*96+.34*field(38,36)+.084*field(201,180)
for j in range(-2,3):
    for k in range(-2,3):
        x=np.floor(xx).astype(int)+k;y=np.floor(yy).astype(int)+j
        pt=p[y%96,x%96]
        dist=(x+pt[:,:,0]-xx)**2+(y+pt[:,:,1]-yy)**2
        b=np.minimum(b,np.maximum(a,dist));a=np.minimum(a,dist)
height=-np.exp(-12*(np.sqrt(b)-np.sqrt(a)))*.23+field(75,69)*.046+field(220,212)*.077+field(700,612)*.028
def delta(ax):return np.roll(height,1,ax)-np.roll(height,-1,ax)
n=np.stack((delta(1),-delta(0),np.ones_like(u)),axis=2)
n/=np.linalg.norm(n,axis=2,keepdims=True)
Image.fromarray(((n+1)*127.5).astype('uint8')).save(OUTPUT / 'grain.png')
