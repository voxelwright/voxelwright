# Join parallel normal and mask bakes. Both read the same outside geometry and UVs.
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from glbw import attach_mask

normal, png, out = sys.argv[1:]
with open(png, 'rb') as f:
    attach_mask(normal, out, f.read())
