# Classes for the main gate: faces behind grown panes relabelled cabin (#960; was inline in assemble.sh).
#   python -I gate_classes.py <classes-fixed.npy> <pane-covered-faces.npy> <out classes-gate.npy>
import sys
import numpy as np
clsp, facep, outp = sys.argv[1:4]
c = np.load(clsp); f = np.load(facep); c[f] = 1; np.save(outp, c); print('faces behind grown panes relabelled cabin for the gate:', len(f))
