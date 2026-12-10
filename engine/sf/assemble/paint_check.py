# The normal bake took (normalbake.py's report: every baked part has texels), then the baked car becomes the car (#976).
#   python -I paint_check.py <car-normal.json> <car-normal.glb> <out car.glb> [car-masked.glb]
# car-masked.glb is car-normal.glb with lampmask.py's mask map attached (#961); when given, it becomes the car instead.
import sys, json, shutil
repp, glbp, outp = sys.argv[1:4]; glbp = sys.argv[4] if len(sys.argv) > 4 else glbp
parts = json.load(open(repp))['parts']; print('baked texels', {k: v['texels'] for k, v in parts.items()})
if not parts or not all(v['texels'] > 0 for v in parts.values()): sys.exit('paint_check: the normal bake took no texels')
shutil.copyfile(glbp, outp)
