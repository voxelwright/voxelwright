"""Wall lines fitted on half the lidar, so the other half can judge. Every return falls in `learn` or `judge` by a fixed
draw over the survey file, and nothing later in this experiment reads a `judge` return except `measure.py`.

    split.py SURVEY.zip      # writes ~/.cache/vw-1867/learn/exp1/fronts/*.json and nothing else"""
import json
import pathlib
import sys
import zipfile

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent.parent), str(HERE.parent)]
import fronts  # noqa: E402
import world  # noqa: E402

OUT = pathlib.Path('~/.cache/vw-1867/learn/exp1').expanduser()


def halves():
    """World points of each half."""
    p, code = world.lidar()
    p, learn = p[code != 7], np.random.default_rng(1867).random(len(code)) < .5
    learn = learn[code != 7]
    return p[learn], p[~learn]


if __name__ == '__main__':
    with zipfile.ZipFile(sys.argv[1]) as z:
        layers = {k: json.loads(z.read(f'{k}.geojson'))['features'] for k in ('footprints', 'streets', 'addresses')}
    (OUT / 'fronts').mkdir(parents=True, exist_ok=True)
    fronts.block(layers, halves()[0], 'VALENCIA ST', '20TH ST', '21ST ST', OUT / 'fronts')
