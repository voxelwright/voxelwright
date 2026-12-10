# The uncut route's gate (#1002), one file.
#   python -I gate_uncut.py <maskgate.json> <lampgate.json> <wheelgate.json> <zebra-car.json> <crease.json> <out gate.json> [<lampshape.json>]
#                           [--coregate <coregate.json>] [--source-zebra <zebra-source.json>]
# glass IoU against the key views (maskgate.py), lamp area on each side (lampgate.py, its 250 cm2 floor unchanged), wheel fit (wheelgate_uncut.py),
# paint reflection (zebra.py on car.glb: the PAINT stripe-edge stray p95 in every view with enough paint measured, within its 15 mm limit, and
# with --source-zebra within one pixel of zebra's render of the faired source's own reading in that view: #976, the 15 mm limit passed every car
# whose 8-bit map kinked its lines at the low mesh's triangles, the Rove's side reading 11.9 mm against its source's 5.4) and
# crease (crease.py: the car keeps at least 80% of the faired source's turn across its character lines, the source drawn from its own geometry) and, with --ref-views,
# tail-lamp shape (lampshape.py: each side's game lamp against the reference rear view's red lamp pixels, IoU at least 0.7).
# zebra.py's glass rows are left out on purpose: on this route the game draws glass from the mask map's R channel, shading it as glass over
# the sealed body's own surface; the mesh has no pane whose reflection could be judged apart from the paint around it (zebra.py then
# guesses glass from dark pixels, which on a sealed body measures dark paint and trim as well). The two-mesh rows (cabin share, panes,
# pane gap, poke, overlap, smoothness, bend, texel size) do not exist here: there is one sealed mesh.
import sys, json
argv = list(sys.argv[1:])
cc_path = src_path = None
pos = []
i = 0
while i < len(argv):
    if argv[i] == '--coregate' and i + 1 < len(argv):
        cc_path = argv[i + 1]
        i += 2
    elif argv[i] == '--source-zebra' and i + 1 < len(argv):
        src_path = argv[i + 1]
        i += 2
    else:
        pos.append(argv[i])
        i += 1
mg, lg, wg, zg, cg, outp = pos[:6]
ls = pos[6] if len(pos) > 6 else None
m, l, w, z, c = (json.load(open(p)) for p in (mg, lg, wg, zg, cg))
lim = z['limit_edge_mm_p95']
paint = {vn: vv['paint']['edge_mm_p95'] for vn, vv in z['views'].items() if vv['paint']['measured_m2'] >= 0.05}
paint_ok = bool(paint) and all(v <= lim for v in paint.values())
added = {}
if src_path:   # what the car adds over its own source, at most one pixel of zebra's render of that view
    sv = json.load(open(src_path))['views']
    added = {vn: round(paint[vn] - sv[vn]['paint']['edge_mm_p95'], 1) for vn in paint if vn in sv and sv[vn]['paint']['edge_mm_p95'] is not None}
    over = {vn: a for vn, a in added.items() if a > z['views'][vn]['mm_per_px']}
    paint_ok = paint_ok and len(added) == len(paint) and not over
share = c['min_share_of_ref']['car']
rows = {'glass_iou': {'pass': bool(m['PASS']), 'why': m['why'], 'iou': m['glass_rows']},
        'lamps': {'pass': bool(l['PASS']), 'why': l['why']},
        'wheel_fit': {'pass': bool(w['pass']), 'why': 'every wheel sits in its arch, one ground plane' if w['pass'] else 'see wheelgate.json'},
        'paint_reflection': {'pass': paint_ok, 'edge_mm_p95': paint, 'limit_mm': lim, 'added_over_source_mm': added,
                             'why': f'paint reflection lines stray at most {lim} mm (p95) in every view, and at most a zebra pixel more than the source\'s' if paint_ok
                             else f'paint reflection lines stray over {lim} mm (p95), or over a zebra pixel more than the faired source\'s ({added} mm): see work/zebra/'},
        'crease': {'pass': bool(c['pass_at_0.8']['car']), 'share_of_source': share, 'why': 'the car keeps at least 80% of the faired source\'s crease turn'}}
if cc_path:
    cc = json.load(open(cc_path))
    rows['coarse_core'] = {'pass': bool(cc['PASS']), 'why': cc.get('why', 'see gates/coregate.json'), 'checks': cc.get('pass', {})}
if ls:
    t = json.load(open(ls))
    rows['tail_lamp_shape'] = {'pass': bool(t['PASS']), 'why': t['why'], 'iou': {k: v['iou'] for k, v in t['sides'].items()}, 'floor': t['iou_floor']}
res = {'route': 'uncut', 'rows': rows, 'PASS': all(r['pass'] for r in rows.values())}
json.dump(res, open(outp, 'w'), indent=1); print(json.dumps({k: (v['pass'] if isinstance(v, dict) else v) for k, v in {**rows, 'PASS': res['PASS']}.items()}))
