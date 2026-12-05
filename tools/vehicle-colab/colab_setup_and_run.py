"""Colab VM runner: install headless Blender 4.2 LTS if missing and execute split_wheels_glb.py."""

import json
import os
import re
import subprocess
import urllib.request

BLENDER_DIR = '/opt/blender'
if not os.path.exists('/usr/local/bin/blender'):
    index_url = 'https://download.blender.org/release/Blender4.2/'
    html = urllib.request.urlopen(index_url, timeout=30).read().decode('utf-8', 'ignore')
    matches = sorted(set(re.findall(r'blender-4\.2\.\d+-linux-x64\.tar\.xz', html)))
    assert matches, f'No Blender 4.2 linux-x64 archive found at {index_url}'
    tarball = matches[-1]
    print('Downloading', tarball, flush=True)
    subprocess.run(['wget', '-q', index_url + tarball, '-O', '/tmp/blender.tar.xz'], check=True)
    os.makedirs(BLENDER_DIR, exist_ok=True)
    subprocess.run(['tar', '-xf', '/tmp/blender.tar.xz', '--strip-components=1', '-C', BLENDER_DIR], check=True)
    os.remove('/tmp/blender.tar.xz')
    subprocess.run(['ln', '-sf', f'{BLENDER_DIR}/blender', '/usr/local/bin/blender'], check=True)

ver = subprocess.run(['blender', '--version'], capture_output=True, text=True, check=True)
print(ver.stdout.strip(), flush=True)

cfg = json.dumps({
    'input_glb': '/content/hunyuan3d-pro.glb',
    'output_glb': '/content/richter-k3-lci.glb',
})
res = subprocess.run(
    ['blender', '--background', '--python', '/content/split_wheels_glb.py', '--', cfg],
    capture_output=True,
    text=True,
)
print(res.stdout[-4000:], flush=True)
if res.stderr:
    print('STDERR:', res.stderr[-2000:], flush=True)
assert res.returncode == 0, f'Blender exited with status {res.returncode}'

out_path = '/content/richter-k3-lci.glb'
size = os.path.getsize(out_path)
print(f'Verified output: {out_path} ({size / (1024 * 1024):.2f} MB)', flush=True)
assert size > 10 * 1024 * 1024, f'Unexpectedly small output GLB ({size} bytes)'
