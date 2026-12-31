"""The sound of the rig's test film. From the repository:
    PYTHONPATH=.agents/skills/trailer/rig uv run --no-project --with numpy --with scipy python <production>/sound.py
"""
from pathlib import Path
from desk import Desk

s = Desk(Path(__file__).parent)
hill, cafe, quay = (s.at(take, 0) for take in ('hill', 'cafe', 'quay'))

s.bed('beds/wind', hill, cafe, [(0, -10), (2.4, 0), (cafe, -8)])
s.engine(hill, cafe, [(0, 4600), (1.5, 5900), (cafe, 4800)], [(0, -8), (2, 4), (cafe, -4)], doppler=[(0, 1.06), (2, 1.06), (2.6, .9), (cafe, .9)], up=1.25)

s.bed('beds/amb_park', cafe, quay, [(cafe, -3), (quay, -3)])
s.hit(215 / 60, 'delivery_order_0', 6, .35, room=-30)
for i in range(6): s.hit(cafe + .2 + i * .36, f'world_step_{i % 4}', -7, -.4 + i * .13, room=-24)

s.bed('beds/rain', quay, s.end, [(quay, -7), (s.end, -5)])
s.bed('beds/police_yelp', quay, s.end, [(quay, -8), (s.end, -4)], room=-9, front=True)
s.engine(quay, quay + 2.4, [(quay, 4300), (quay + 2.4, 5000)], [(quay, -8), (quay + 2, 2), (quay + 2.4, -8)], up=1.25)
for i, t in enumerate((1.5, 1.62, 1.75, 2.3)): s.hit(quay + t, 'world_shot_0', 9, -.4 + i * .2, room=-8)

s.master(listen={'order': 215 / 60, 'first shot': quay + 1.5})
