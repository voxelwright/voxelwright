# Rewrite a GLB with some bufferViews replaced (image bytes, accessor data). Every bufferView is re-laid in order,
# 4-byte aligned; nothing else in the JSON changes except offsets/lengths.
import json, struct

def load(path):
    b = open(path, 'rb').read(); off = 12; J = B = None
    while off < len(b):
        ln, ty = struct.unpack_from('<II', b, off)
        if ty == 0x4E4F534A: J = json.loads(b[off + 8:off + 8 + ln])
        elif ty == 0x004E4942: B = b[off + 8:off + 8 + ln]
        off += 8 + ln
    return J, B

def save(path, J, B, replace):
    """replace: {bufferView index: bytes}. Accessors keep their byteOffset within the view."""
    out = bytearray(); views = J['bufferViews']
    for i, v in enumerate(views):
        data = replace[i] if i in replace else B[v.get('byteOffset', 0):v.get('byteOffset', 0) + v['byteLength']]
        while len(out) % 4: out.append(0)
        v['byteOffset'] = len(out); v['byteLength'] = len(data); out += data
    while len(out) % 4: out.append(0)
    J['buffers'] = [{'byteLength': len(out)}]
    js = json.dumps(J, separators=(',', ':')).encode()
    js += b' ' * ((4 - len(js) % 4) % 4)
    total = 12 + 8 + len(js) + 8 + len(out)
    with open(path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, total)); f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(out), 0x004E4942)); f.write(bytes(out))
