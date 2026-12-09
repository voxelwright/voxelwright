# Wheel-well faces of the classes relabelled by the wells measured on the mesh (#960; was inline in assemble.sh).
#   CAR_MM=<car length mm> python -I wellfix.py <faired body.glb> <wells.json> <source classes.npy> <out classes.npy>
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import glbio, report
srcp, wellp, clsp, outp = sys.argv[1:5]
w = json.load(open(wellp)); w['_left_sign_key'] = 'left' if w['front_is'] == 'x<0' else 'right'
m = glbio.read(srcp, want_image=False); to, MM = report.frame(m['pos']); cen = to(m['pos'])[m['idx']].mean(1)
np.save(outp, report.well_fix(np.load(clsp), cen, w))
