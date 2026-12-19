# car.json from the stage outputs.   python -I manifest.py <work dir> <out dir> <stage seconds json> [gate] [uncut]
# `uncut` (#1002): one `outside` part, no panes, no split and no skinfix, so those records are the route's own notes, not files.
import sys, json, os
wd, out, sp = sys.argv[1:4]
UNCUT = 'uncut' in sys.argv[4:]
red = json.load(open(f'{wd}/reduce.json')); whl = json.load(open(f'{wd}/wheels.json')); st = json.load(open(sp))
pan = {'panes': []} if UNCUT else json.load(open(f'{wd}/panes.json'))
spl = {'route': 'uncut', 'socket_candidates_over_2000_faces': [], 'note': 'uncut: one sealed mesh, no split'} if UNCUT else json.load(open(f'{wd}/split.json'))
skin = {'route': 'uncut', 'note': 'uncut: no skin fix'} if UNCUT else json.load(open(f'{wd}/skinfix.json'))
gate = json.load(open(f'{out}/gate.json')) if 'gate' in sys.argv[4:] else None
nodes = {k: {'tris': v['tris'], 'colour_px': v['texture_px'], 'normal_px': v['texture_px'] if v['normal_map'] else None} for k, v in red['parts'].items()}
for p in pan['panes']: nodes[p['name']] = {'tris': None, 'colour_px': None, 'material': 'pane_tint (dark, alpha 0.75)', 'area_m2': p['area_m2']}
m = {'car_length_mm': float(os.environ['CAR_MM']), 'route': 'uncut' if UNCUT else 'twomesh', 'skinfix': skin, 'nodes': nodes, 'split': spl, 'panes': pan['panes'],
     'lamp_caps': {'done': [], 'not_done': spl['socket_candidates_over_2000_faces'], 'note': 'out of scope here (another job builds the caps); sockets stay open; listed are cabin-class pieces split off the main cabin'},
     'wheels': whl, 'seconds_per_stage': st}
wheel_arg = next((a[6:] for a in sys.argv[4:] if a.startswith('wheel=')), None)
if wheel_arg and os.path.exists(wheel_arg):
    wp = json.load(open(wheel_arg))
    if wp.get('ok', True) and isinstance(wp.get('id'), str) and wp['id'] and os.path.exists(f'{out}/wheel.bin'):
        m['wheel_id'] = wp['id']
        m['wheel_pack'] = {
            'id': wp['id'], 'rim_share': wp.get('rim_share'), 'spoke_count': wp.get('spoke_count'),
            'style': wp.get('style'), 'tread': wp.get('tread'),
        }
    elif wp.get('fallback'):
        m['wheel_pack'] = {'fallback': True, 'reason': wp.get('reason')}
hw_arg = next((a[9:] for a in sys.argv[4:] if a.startswith('hardware=')), None)
if hw_arg and os.path.exists(hw_arg):
    hw = json.load(open(hw_arg))
    enabled = hw.get('enabled', True)
    m['rear_hardware'] = {
        'enabled': bool(enabled),
        'present': bool(hw.get('present')),
        'exhaust_layout': hw.get('exhaust_layout', 'none'),
        'diffuser': bool((hw.get('diffuser') or {}).get('built')),
        'triangles': int(hw.get('triangles', 0)),
    }
    if enabled and hw.get('present') and isinstance(hw.get('exhaust_tips'), list) and len(hw['exhaust_tips']) > 0:
        m['exhaust_tips'] = hw['exhaust_tips']
json.dump(m, open(f'{out}/car.json', 'w'), indent=1); print('manifest', f'{out}/car.json')
