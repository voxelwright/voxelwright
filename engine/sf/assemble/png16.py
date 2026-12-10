# 16-bit RGB PNG for the car's normal map (#976): an 8-bit map steps every reflection line (a code is 0.45 deg). Pillow keeps
# only 8 bits of a 16-bit colour PNG, so the assembler writes and reads these itself. Rows are written with the Up filter
# (a smooth map's rows differ little, so they deflate well); the reader takes filters None and Up, the two this writer uses.
import struct, zlib
import numpy as np

SIG = b'\x89PNG\r\n\x1a\n'

def is16(data):
    return data[:8] == SIG and data[12:16] == b'IHDR' and data[24] == 16

def write(a):
    """uint16 [H, W, 3] -> PNG bytes."""
    a = np.ascontiguousarray(a, '>u2'); H, W, C = a.shape
    if C != 3: raise ValueError('png16: RGB only')
    rows = a.reshape(H, W * 3).view(np.uint8).reshape(H, W * 6)
    up = rows.copy(); up[1:] = rows[1:] - rows[:-1]   # uint8 wraps, as the Up filter does
    raw = np.concatenate([np.full((H, 1), 2, np.uint8), up], 1).tobytes()
    def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return SIG + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 16, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b'')

def read(data):
    """PNG bytes (16-bit RGB or RGBA, filters None/Up) -> uint16 [H, W, 3]."""
    if not is16(data): raise ValueError('png16: not a 16-bit PNG')
    at, idat, W = 8, [], 0
    while at < len(data):
        n, t = struct.unpack_from('>I4s', data, at)
        if t == b'IHDR':
            W, H, depth, ctype, _, _, inter = struct.unpack_from('>IIBBBBB', data, at + 8)
            if ctype not in (2, 6) or inter: raise ValueError(f'png16: colour type {ctype}, interlace {inter} not read')
            C = 3 if ctype == 2 else 4
        elif t == b'IDAT': idat.append(data[at + 8:at + 8 + n])
        elif t == b'IEND': break
        at += 12 + n
    raw = np.frombuffer(zlib.decompress(b''.join(idat)), np.uint8).reshape(H, 1 + W * C * 2)
    f = raw[:, 0]
    if not np.isin(f, (0, 2)).all(): raise ValueError(f'png16: row filters {sorted(set(f.tolist()) - {0, 2})} not read (only None and Up)')
    rows = raw[:, 1:].copy()
    for y in range(1, H):   # Up adds the row above (already decoded); None leaves the row
        if f[y] == 2: rows[y] += rows[y - 1]
    return rows.view('>u2').reshape(H, W, C)[..., :3].astype(np.uint16)
