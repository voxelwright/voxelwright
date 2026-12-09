# The uncut route's gate (#1002): the three rows in one file.   python -I gate_uncut.py <maskgate.json> <lampgate.json> <wheelgate.json> <out gate.json>
# glass IoU against the key views (maskgate.py), lamp area on each side (lampgate.py, its 250 cm2 floor unchanged), wheel fit (wheelgate_uncut.py).
# The two-mesh rows (cabin share, panes, pane gap, poke, overlap, smoothness, bend, texel size) do not exist here: there is one sealed mesh.
import sys, json
mg, lg, wg, outp = sys.argv[1:5]
m, l, w = (json.load(open(p)) for p in (mg, lg, wg))
rows = {'glass_iou': {'pass': bool(m['PASS']), 'why': m['why'], 'iou': m['glass_rows']},
        'lamps': {'pass': bool(l['PASS']), 'why': l['why']},
        'wheel_fit': {'pass': bool(w['pass']), 'why': 'every wheel sits in its arch, one ground plane' if w['pass'] else 'see wheelgate.json'}}
res = {'route': 'uncut', 'rows': rows, 'PASS': all(r['pass'] for r in rows.values())}
json.dump(res, open(outp, 'w'), indent=1); print(json.dumps({k: (v['pass'] if isinstance(v, dict) else v) for k, v in {**rows, 'PASS': res['PASS']}.items()}))
