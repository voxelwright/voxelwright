"""Thin Car Factory wrapper for the 4-view studio de-lighting stage (#2097, #1970).

Usage:
  python -I -B engine/factory/programs/delight_views.py <in_views_dir> <out_views_dir> [report.json]
      [--mode auto|stabledelight|lab] [--no-delight]

Delegates to `engine/sf/assemble/delight.py` so standalone factory view de-lighting and the
assembler's pre-`skin.py` de-lighting node share one implementation and JSON report schema.
"""
import argparse
import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_ASSEMBLE = os.path.abspath(os.path.join(_HERE, '..', '..', 'sf', 'assemble'))
if _ASSEMBLE not in sys.path:
    sys.path.insert(0, _ASSEMBLE)

import delight  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser(prog='delight_views.py', description='De-light a 4-view studio directory.')
    ap.add_argument('in_dir', help='input views directory (front/left/rear/right .png)')
    ap.add_argument('out_dir', help='output views directory')
    ap.add_argument('report', nargs='?', default='delight.json', help='output JSON report path (default: delight.json)')
    ap.add_argument('--mode', default='auto', choices=['auto', 'stabledelight', 'lab'],
                    help='de-lighting backend (default: auto -> stabledelight if cached+CUDA else lab)')
    ap.add_argument('--no-delight', action='store_true', help='pass through unchanged')
    o = ap.parse_args(argv)

    if not os.path.isdir(o.in_dir):
        raise SystemExit(f'delight_views: input directory does not exist: {o.in_dir}')

    rep = delight.delight_dir(o.in_dir, o.out_dir, mode=o.mode, enabled=not o.no_delight)
    rep_dir = os.path.dirname(os.path.abspath(o.report))
    if rep_dir:
        os.makedirs(rep_dir, exist_ok=True)
    with open(o.report, 'w', encoding='utf-8') as f:
        json.dump(rep, f, indent=1)
        f.write('\n')
    print(json.dumps({
        'enabled': rep['enabled'],
        'mode': rep['mode'],
        'pixels_delit': rep['pixels_delit'],
        'mean_hue_delta_srgb': rep['mean_hue_delta_srgb'],
    }))


if __name__ == '__main__':
    main()
