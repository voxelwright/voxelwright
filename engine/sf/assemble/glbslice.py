# GLB reader: each named node as (vertices, triangles), and the centre-plane cut of a mesh (photogate.py; #960).
import json, struct, sys, numpy as np
from PIL import Image, ImageDraw
CT={5120:np.int8,5121:np.uint8,5122:np.int16,5123:np.uint16,5125:np.uint32,5126:np.float32}; NC={'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}
def parts(path):
    b=open(path,'rb').read(); off=12
    while off<len(b):
        ln,ty=struct.unpack_from('<II',b,off)
        if ty==0x4E4F534A: J=json.loads(b[off+8:off+8+ln])
        elif ty==0x004E4942: B=b[off+8:off+8+ln]
        off+=8+ln
    def acc(i):
        a=J['accessors'][i]; v=J['bufferViews'][a['bufferView']]; o=v.get('byteOffset',0)+a.get('byteOffset',0); n=NC[a['type']]; dt=np.dtype(CT[a['componentType']])
        st=v.get('byteStride',0)
        if st and st!=n*dt.itemsize:
            raw=np.frombuffer(B,np.uint8,count=st*a['count'],offset=o).reshape(a['count'],st)[:,:n*dt.itemsize]; return np.ascontiguousarray(raw).view(dt).reshape(a['count'],n)
        return np.frombuffer(B,dt,count=a['count']*n,offset=o).reshape(a['count'],n)
    out={}
    for nd in J['nodes']:
        if 'mesh' not in nd: continue
        V=[];I=[];base=0
        for p in J['meshes'][nd['mesh']]['primitives']:
            v=acc(p['attributes']['POSITION']).astype(float); i=acc(p['indices']).reshape(-1,3).astype(np.int64)+base; V.append(v); I.append(i); base+=len(v)
        out[nd.get('name','?')]=(np.concatenate(V),np.concatenate(I))
    return out
def segs(v,idx,zc):
    d=v[:,2]-zc; t=d[idx]; cross=(t.min(1)<0)&(t.max(1)>0); out=[]
    for tri in idx[cross]:
        pts=[]
        for a,b in ((0,1),(1,2),(2,0)):
            da,db=d[tri[a]],d[tri[b]]
            if (da<0)!=(db<0):
                f=da/(da-db); pts.append(v[tri[a]]+f*(v[tri[b]]-v[tri[a]]))
        if len(pts)==2: out.append((pts[0][:2],pts[1][:2]))
    return out
