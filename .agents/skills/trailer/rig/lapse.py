#!/usr/bin/env python3
"""A long-exposure time-lapse that eases down into real time, for a street or a depot seen over hours.

    lapse.py <in.mp4> <out.mp4> <seconds out> <real> <end>

The take runs from 0 to `end` seconds of the world; from `real` on it plays at its own speed. Every frame of the take between
two frames of the film is averaged in linear light, so cars leave trails instead of flickering.
"""
import subprocess, sys
import numpy as np

W, H, RAMP = 1920, 1080, 22
MARK = 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709'


def edges(frames, real, end, fps=60):
    """Which frame of the take each frame of the film starts on: a steady speed, eased to 1 over RAMP frames, then real time."""
    tail = round((end - real) * fps); fast = frames - tail
    if fast <= RAMP: raise SystemExit(f'{frames} frames leave {fast} for the time-lapse: it needs over {RAMP}')
    def speeds(v): return [v if i < fast - RAMP else 1 + (v - 1) * (1 - (lambda u: u * u * (3 - 2 * u))((i - fast + RAMP + 1) / RAMP)) for i in range(fast)]
    low, high = 1.0, 500.0
    for _ in range(60):
        v = (low + high) / 2
        if sum(speeds(v)) < real * fps: low = v
        else: high = v
    return np.cumsum([0.0, *speeds(low), *[1.0] * tail]), low


def main(source, out, seconds, real, end):
    at, speed = edges(round(float(seconds) * 60), float(real), float(end)); size = W * H * 3
    print(f'{speed:.1f} times real time, then real time from frame {len(at) - 1 - round((float(end) - float(real)) * 60)}')
    reader = subprocess.Popen(['ffmpeg', '-v', 'error', '-i', source, '-vf', 'scale=in_color_matrix=bt709:in_range=tv,format=rgb24', '-f', 'rawvideo', '-'], stdout=subprocess.PIPE, bufsize=size * 4)
    writer = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', '60', '-i', '-', '-vf', f'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,{MARK}', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '10', out], stdin=subprocess.PIPE)
    linear = ((np.arange(256) / 255) ** 2.2).astype(np.float32); back = np.round((np.arange(65536) / 65535) ** (1 / 2.2) * 255).astype(np.uint8)
    read, ended = 0, False
    for i in range(len(at) - 1):
        first, last = round(at[i]), max(round(at[i]) + 1, round(at[i + 1])); light, n = np.zeros((H, W, 3), np.float32), 0
        while read < last:
            raw = reader.stdout.read(size); read += 1
            if len(raw) < size: ended = True; break
            if read > first: light += linear[np.frombuffer(raw, np.uint8).reshape(H, W, 3)]; n += 1
        if ended: break
        writer.stdin.write(raw if n == 1 else back[(light / n * 65535).astype(np.uint16)].tobytes())
    writer.stdin.close(); reader.kill()
    if writer.wait(): raise SystemExit('ffmpeg could not write the film')
    if ended: raise SystemExit(f'the take ended after {read - 1} frames; it needs {round(at[-1])}')


if __name__ == '__main__':
    if len(sys.argv) != 6: raise SystemExit(__doc__)
    main(*sys.argv[1:])
