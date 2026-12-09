# car.json from the stage outputs.   python -I manifest.py <work dir> <out dir> <stage seconds json>
import sys, json, os
wd, out, sp = sys.argv[1:4]
red = json.load(open(f'{wd}/reduce.json')); pan = json.load(open(f'{wd}/panes.json')); whl = json.load(open(f'{wd}/wheels.json'))
spl = json.load(open(f'{wd}/split.json')); st = json.load(open(sp))
gate = json.load(open(f'{out}/gate.json')) if len(sys.argv) > 4 else None
nodes = {k: {'tris': v['tris'], 'colour_px': v['texture_px'], 'normal_px': v['texture_px'] if v['normal_map'] else None} for k, v in red['parts'].items()}
for p in pan['panes']: nodes[p['name']] = {'tris': None, 'colour_px': None, 'material': 'pane_tint (dark, alpha 0.75)', 'area_m2': p['area_m2']}
m = {'car_length_mm': float(os.environ['CAR_MM']), 'skinfix': json.load(open(f'{wd}/skinfix.json')), 'nodes': nodes, 'split': spl, 'panes': pan['panes'],
     'lamp_caps': {'done': [], 'not_done': spl['socket_candidates_over_2000_faces'], 'note': 'out of scope here (another job builds the caps); sockets stay open; listed are cabin-class pieces split off the main cabin'},
     'wheels': whl, 'seconds_per_stage': st}
json.dump(m, open(f'{out}/car.json', 'w'), indent=1); print('manifest', f'{out}/car.json')
