# The paint bake took (smoothshade.py's report: paint texels > 0, panes untouched), then the smoothed car becomes the car (#976;
# was inline in assemble.sh, followed by its copy).   python -I paint_check.py <car-smooth.json> <car-smooth.glb> <out car.glb>
import sys, json, shutil
repp, glbp, outp = sys.argv[1:4]
r = json.load(open(repp)); n = r['body']['texels_paint']; print('paint texels', n)
if not (n > 0 and not r['panes']): sys.exit(1)
shutil.copyfile(glbp, outp)
