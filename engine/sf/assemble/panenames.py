# One owner of the pane names (#1002): the windscreen and rear glass by the opening normal and the car's front, side panes ordered
# front to back as front_door, rear_door, quarter. Used by panes.py (the openings found) and glasspanes.py (after the candidate
# openings with no glass over them are dropped, the survivors join the order).
import numpy as np
def assign(panes, front_sign):
    for p in panes:
        n = np.array(p['normal']); x = p['centre_mm'][0]; p.pop('side', None)
        if abs(n[2]) < 0.6: p['name'] = 'pane_windscreen' if np.sign(x) == front_sign else 'pane_rear'
        else:
            right = (p['centre_mm'][2] > 0) == (front_sign > 0)  # front x>0, y up -> z>0 is the car's right
            p['side'] = 'right' if right else 'left'
    for side in ('left', 'right'):
        sp = sorted([p for p in panes if p.get('side') == side], key=lambda p: -front_sign * p['centre_mm'][0])
        for i, p in enumerate(sp): p['name'] = f'pane_{side}_' + (['front_door', 'rear_door', 'quarter'][i] if i < 3 else f'extra{i}')
    seen = {}
    for p in panes:   # a second windscreen or rear glass (a recessed candidate that has glass) must not take another's name
        k = seen.get(p['name'], 0); seen[p['name']] = k + 1
        if k: p['name'] += f'_extra{k}'
