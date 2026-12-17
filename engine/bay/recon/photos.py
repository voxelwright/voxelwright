"""Every full-size street panorama Mapillary has in a box, with the metadata the other steps read.

    VW_RECON=~/.village/engine/bay/recon-1867/haight photos.py EAST0 EAST1 NORTH0 NORTH1 [--all] [--metadata] [--wide PIXELS]

EPSG:26910 metres. Writes ROOT/images.json for every image in the box and ROOT/orig/ID.jpg for its panoramas (for
other cameras too with --all, only those at least PIXELS across with --wide). Files already there are kept. The token goes in a header, never in an address or a log.
Photographs are CC BY-SA (Mapillary contributors) and stay out of git."""
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pyproj

import world

FIELDS = ('id,width,height,camera_type,make,model,captured_at,geometry,computed_geometry,computed_altitude,'
          'computed_rotation,camera_parameters,sequence,quality_score,merge_cc,atomic_scale')
TOKEN = Path('~/.village/engine/bay/keys/mapillary.token').expanduser()
STEP = .0008    # degrees: the service answers small boxes reliably and large ones not at all
LIMIT = 2000    # the most images one answer holds


def get(url, token=None):
    head = {'User-Agent': 'village-engine', **({'Authorization': 'OAuth ' + token} if token else {})}
    for tries in range(5):
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers=head), timeout=120).read()
        except OSError as e:
            if tries == 4:
                raise RuntimeError(f'{type(e).__name__} {getattr(e, "code", "")} from {urllib.parse.urlsplit(url).netloc}') from None
            time.sleep(2 * (tries + 1))


def ask(path, token, **query):
    return json.loads(get(f'https://graph.mapillary.com/{path}?{urllib.parse.urlencode(query)}', token))


def within(x0, x1, n0, n1, token):
    back = pyproj.Transformer.from_crs(26910, 4326, always_xy=True)
    corners = [back.transform(a, b) for a in (x0, x1) for b in (n0, n1)]
    w, e = min(c[0] for c in corners), max(c[0] for c in corners)
    s, n = min(c[1] for c in corners), max(c[1] for c in corners)

    def box(w, s, e, n):
        page = ask('images', token, bbox=f'{w:.7f},{s:.7f},{e:.7f},{n:.7f}', fields=FIELDS, limit=LIMIT)['data']
        if len(page) < LIMIT:
            return page
        x, y = (w + e) / 2, (s + n) / 2     # a full page may be cut short: ask for its quarters
        return [m for q in ((w, s, x, y), (x, s, e, y), (w, y, x, n), (x, y, e, n)) for m in box(*q)]

    nx, ny = math.ceil((e - w) / STEP), math.ceil((n - s) / STEP)
    dx, dy = (e - w) / nx, (n - s) / ny
    cells = [(w + i * dx, s + j * dy, w + (i + 1) * dx, s + (j + 1) * dy) for i in range(nx) for j in range(ny)]
    with ThreadPoolExecutor(4) as pool:
        return {m['id']: m for page in pool.map(lambda c: box(*c), cells) for m in page if 'computed_rotation' in m}


def original(i, out, token):
    path = out / f'{i}.jpg'
    if not path.exists():
        url = ask(i, token, fields='thumb_original_url').get('thumb_original_url')
        if not url:
            return 0
        part = path.with_suffix('.part')
        part.write_bytes(get(url))
        part.replace(path)
    return path.stat().st_size


if __name__ == '__main__':
    box, token = list(map(float, sys.argv[1:5])), TOKEN.read_text().strip()
    out = world.ROOT / 'orig'
    out.mkdir(parents=True, exist_ok=True)
    found = within(*box, token)
    (world.ROOT / 'images.json').write_text(json.dumps(list(found.values())))
    least = int(sys.argv[sys.argv.index('--wide') + 1]) if '--wide' in sys.argv else 0
    want = [m['id'] for m in found.values() if m['width'] >= least]
    want = [i for i in want if '--all' in sys.argv or found[i].get('camera_type') in ('spherical', 'equirectangular')]
    print(f'{len(found)} images, {len(want)} to keep at full size', flush=True)
    if '--metadata' not in sys.argv:
        with ThreadPoolExecutor(6) as pool:
            sizes = list(pool.map(lambda i: original(i, out, token), want))
        print(f'{sum(s > 0 for s in sizes)} held, {sum(sizes) / 1e9:.2f} GB, {sizes.count(0)} without an original')
