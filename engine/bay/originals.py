"""Every city panorama at its original size, straight into the private cloud backup (#1867).

    python3 engine/bay/originals.py [SQUARE ...] [--limit N]

The first sweep kept 2048 px copies. Those lose trim, signs and parapet shape, and both the reconstruction and the image
model need them. For each square of the `panoramas` set this fetches the originals and all the metadata Mapillary
publishes, writes sf-city/mapillary-originals/<square>.tar and, once the tar's hash is confirmed there, <square>.json.
That last file marks the square as done, so a stopped run carries on. Only one square is on this disk at a time.

Needs the private Mapillary token, which goes in a header and never in an address or a log."""
import argparse
import datetime
import hashlib
import http.client
import io
import json
import shutil
import sys
import tarfile
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from preserve import BAY, MAPILLARY, backup_remote, rclone

FIELDS = ('id,creator,width,height,camera_type,make,model,captured_at,geometry,computed_geometry,altitude,computed_altitude,'
          'compass_angle,computed_compass_angle,computed_rotation,camera_parameters,exif_orientation,sequence,quality_score,'
          'merge_cc,atomic_scale,thumb_original_url')
TOKEN = BAY / 'keys/mapillary.token'
SWEEP = BAY / 'prestage-1867/dense-360'
WORK = BAY / 'originals-work'
SPARE = 20e9        # bytes always left free on this disk
TOGETHER = 48       # photographs in memory at once


def get(url, token=None):
    head = {'User-Agent': 'village-engine', **({'Authorization': 'OAuth ' + token} if token else {})}
    for tries in range(5):
        wait = 2 * 2 ** tries
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers=head), timeout=180).read()
        except urllib.error.HTTPError as e:
            why = str(e.code)
            if e.code in (429, 503):
                asked = e.headers.get('Retry-After', '')
                wait = max(int(asked) if asked.isdigit() else 0, 30 * (tries + 1))
            elif e.code < 500:
                break
        except (OSError, http.client.HTTPException) as e:
            why = type(e).__name__
        if tries < 4:
            time.sleep(wait)
    raise RuntimeError(f'{why} from {urllib.parse.urlsplit(url).netloc}')


def jpeg_size(data):
    """Width and height from a JPEG's own header, or None if it is not a whole JPEG. Some files end in kilobytes of zeros."""
    if data[:2] != b'\xff\xd8' or b'\xff\xd9' not in data.rstrip(b'\0')[-4096:]:
        return None
    at = 2
    while at + 9 < len(data) and data[at] == 0xff:
        mark = data[at + 1]
        if mark == 0xff:
            at += 1
            continue
        if 0xc0 <= mark <= 0xcf and mark not in (0xc4, 0xc8, 0xcc):
            return int.from_bytes(data[at + 7:at + 9], 'big'), int.from_bytes(data[at + 5:at + 7], 'big')
        at += 2 + int.from_bytes(data[at + 2:at + 4], 'big')
    return None


def photograph(i, token):
    """(metadata, bytes), or (metadata, None) when Mapillary offers no original."""
    meta = json.loads(get(f'https://graph.mapillary.com/{i}?fields={FIELDS}', token))
    url = meta.pop('thumb_original_url', None)
    if not url:
        return meta, None
    data = get(url)
    size = jpeg_size(data)
    if not size:
        raise RuntimeError('not a whole JPEG')
    return {**meta, 'held': size, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}, data


def attempt(i, token):
    try:
        return i, *photograph(i, token)
    except (RuntimeError, ValueError) as e:
        return i, None, str(e)


def fetch(square, ids, token, root, one=attempt):
    """True when the square is in the backup. A photograph that failed for now leaves the square to the next run."""
    tar, images, none, failed = WORK / f'{square}.tar', [], [], []
    with tarfile.open(tar, 'w') as out, ThreadPoolExecutor(6) as pool:
        for k in range(0, len(ids), TOGETHER):
            for i, meta, data in pool.map(lambda i: one(i, token), ids[k:k + TOGETHER]):
                if meta is None:
                    failed.append((i, data))
                elif data is None:
                    none.append(meta)
                else:
                    images.append(meta)
                    entry = tarfile.TarInfo(f'{i}.jpg')
                    entry.size, entry.mtime = len(data), meta['captured_at'] // 1000
                    out.addfile(entry, io.BytesIO(data))
            if len(failed) > 10:
                break
    if failed:
        tar.unlink()
        print(f'{square}: left for the next run, {len(failed)} failed, such as {failed[0]}', flush=True)
        return False
    there = f'{root}/mapillary-originals/{square}'
    if images:
        rclone('copyto', tar, there + '.tar')
        with open(tar, 'rb') as f:
            want = hashlib.file_digest(f, 'md5').hexdigest()
        if rclone('md5sum', there + '.tar').stdout.split()[:1] != [want]:
            raise RuntimeError(f'{square}.tar did not arrive whole')
    note = WORK / f'{square}.json'
    note.write_text(json.dumps(dict(
        square=square, fetched=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'), source='Mapillary',
        licence=MAPILLARY, images=images, without_original=none)))
    rclone('copyto', note, there + '.json')
    size = tar.stat().st_size
    tar.unlink()
    note.unlink()
    print(f'{square}: {len(images)} originals, {size / 1e9:.2f} GB, {len(none)} without one', flush=True)
    return True


def main():
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument('squares', nargs='*', metavar='SQUARE')
    cli.add_argument('--limit', type=int, help='stop after this many squares')
    args = cli.parse_args()
    root, token = backup_remote(), TOKEN.read_text().strip()
    listed = rclone('lsf', f'{root}/mapillary-originals', ok=(0, 3)).stdout.split()
    done = {n[:-5] for n in listed if n.endswith('.json')}
    squares = [s for s in args.squares or sorted(p.name for p in SWEEP.iterdir() if (p / 'cameras.json').exists()) if s not in done]
    WORK.mkdir(exist_ok=True)
    left = []
    for square in squares[:args.limit]:
        if shutil.disk_usage(WORK).free < SPARE:
            sys.exit(f'Less than {SPARE / 1e9:.0f} GB free here. Stopped before {square}.')
        ids = [m['id'] for m in json.loads((SWEEP / square / 'cameras.json').read_text())]
        if not fetch(square, ids, token, root):
            left.append(square)
            if len(left) == 3:
                sys.exit(f'Three squares failed ({", ".join(left)}). Stopped: the service may be refusing us.')
    print(f'{len(done)} squares were done before, {len(squares[:args.limit]) - len(left)} now, {len(left)} left over')
    return int(bool(left))


if __name__ == '__main__':
    sys.exit(main())
