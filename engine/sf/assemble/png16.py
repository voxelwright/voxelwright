# 16-bit RGB PNG for the car's normal map (#976): an 8-bit map steps every reflection line (a code is 0.45 deg). Pillow keeps
# only 8 bits of a 16-bit colour PNG, so the assembler writes and reads these itself. Rows are written with the Up filter
# (a smooth map's rows differ little, so they deflate well); the reader takes filters None and Up, the two this writer uses.
import struct, zlib
from concurrent.futures import ThreadPoolExecutor
import numpy as np

SIG = b'\x89PNG\r\n\x1a\n'

def is16(data):
    return len(data) >= 25 and data[:8] == SIG and data[12:16] == b'IHDR' and data[24] == 16

def compress(raw, block=8 << 20):
    """One zlib stream. Independent deflate blocks keep a 4K bake off one core."""
    if len(raw) <= block:
        return zlib.compress(raw, 1)
    def encode(start):
        stream = zlib.compressobj(1, wbits=-zlib.MAX_WBITS)
        end = start + block
        # Byte-align interior blocks. Only the last one sets BFINAL.
        mode = zlib.Z_FINISH if end >= len(raw) else zlib.Z_SYNC_FLUSH
        return stream.compress(raw[start:end]) + stream.flush(mode)
    with ThreadPoolExecutor(max_workers=6) as pool:
        chunks = pool.map(encode, range(0, len(raw), block))
        return b''.join([zlib.compress(b'', 1)[:2], *chunks, struct.pack('>I', zlib.adler32(raw))])

def write(a):
    """uint16 [H, W, 3] -> PNG bytes."""
    a = np.ascontiguousarray(a, '>u2'); H, W, C = a.shape
    if C != 3: raise ValueError('png16: RGB only')
    rows = a.reshape(H, W * 3).view(np.uint8).reshape(H, W * 6)
    up = np.empty((H, W * 6 + 1), np.uint8)
    up[:, 0] = 2
    up[0, 1:] = rows[0]
    np.subtract(rows[1:], rows[:-1], out=up[1:, 1:])  # uint8 wraps, as the Up filter does
    raw = memoryview(up).cast('B')
    def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return SIG + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 16, 2, 0, 0, 0)) + chunk(b'IDAT', compress(raw)) + chunk(b'IEND', b'')

def _paeth(a, b, c):
    p = a + b - c; pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    return a if pa <= pb and pa <= pc else (b if pb <= pc else c)

def read(data):
    """PNG bytes (16-bit grayscale/LA/RGB/RGBA, any standard row filter) -> uint16 [H, W, 3]."""
    if not is16(data): raise ValueError('png16: not a 16-bit PNG')
    at, idat, W, seen_ihdr, seen_iend = 8, [], 0, False, False
    while at < len(data):
        if at + 12 > len(data): raise ValueError('png16: truncated PNG chunk header')
        n, t = struct.unpack_from('>I4s', data, at)
        end = at + 12 + n
        if end > len(data): raise ValueError(f'png16: truncated {t!r} chunk')
        want_crc = struct.unpack_from('>I', data, at + 8 + n)[0]
        got_crc = zlib.crc32(data[at + 4:at + 8 + n]) & 0xffffffff
        if got_crc != want_crc: raise ValueError(f'png16: CRC mismatch in {t!r} chunk')
        if t == b'IHDR':
            if n != 13: raise ValueError(f'png16: bad IHDR length {n}')
            W, H, depth, ctype, _, _, inter = struct.unpack_from('>IIBBBBB', data, at + 8)
            if depth != 16 or ctype not in (0, 2, 4, 6) or inter: raise ValueError(f'png16: depth {depth}, colour type {ctype}, interlace {inter} not read')
            C = {0: 1, 2: 3, 4: 2, 6: 4}[ctype]; seen_ihdr = True
        elif t == b'IDAT': idat.append(data[at + 8:at + 8 + n])
        elif t == b'IEND':
            if n != 0: raise ValueError(f'png16: bad IEND length {n}')
            seen_iend = True; break
        at = end
    if not seen_ihdr or not seen_iend: raise ValueError('png16: incomplete PNG (missing IHDR or IEND)')
    bpp = C * 2
    raw = np.frombuffer(zlib.decompress(b''.join(idat)), np.uint8).reshape(H, 1 + W * bpp)
    f = raw[:, 0]
    if not np.isin(f, (0, 1, 2, 3, 4)).all(): raise ValueError(f'png16: unknown row filters {sorted(set(f.tolist()) - {0, 1, 2, 3, 4})}')
    rows = raw[:, 1:].copy()
    if np.isin(f, (0, 2)).all():
        for y in range(1, H):
            if f[y] == 2: rows[y] += rows[y - 1]
    else:
        row_len = W * bpp
        for y in range(H):
            ft = int(f[y])
            if ft == 0: continue
            r = rows[y]; prev = rows[y - 1] if y > 0 else None
            if ft == 2:
                if prev is not None: r += prev
            elif ft == 1:
                for i in range(bpp, row_len): r[i] = (int(r[i]) + int(r[i - bpp])) & 0xff
            elif ft == 3:
                for i in range(row_len):
                    a = int(r[i - bpp]) if i >= bpp else 0; b = int(prev[i]) if prev is not None else 0
                    r[i] = (int(r[i]) + ((a + b) >> 1)) & 0xff
            elif ft == 4:
                for i in range(row_len):
                    a = int(r[i - bpp]) if i >= bpp else 0; b = int(prev[i]) if prev is not None else 0
                    c = int(prev[i - bpp]) if (prev is not None and i >= bpp) else 0
                    r[i] = (int(r[i]) + _paeth(a, b, c)) & 0xff
    arr = rows.view('>u2').reshape(H, W, C).astype(np.uint16)
    return np.repeat(arr[..., :1], 3, axis=2) if ctype in (0, 4) else arr[..., :3]
