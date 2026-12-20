# Missing faces or inverted hardware

**Exactly half a hood, roof or trunk.** Inspect the sampled parameter endpoints.
Valor's helper defaulted to [0, 1] for patches defined on [−1, 1]. Passing the
signed interval restored both halves. Check the centerline and both outer edges.

**Most of the shell vanishes after cutting apertures.** Compare triangle
coverage before and after adding one contour. Hoshi's constrained Delaunay
call needed each input contour counterclockwise in its working plane.
For a simple open list of 2D points without a repeated closing vertex:

```python
def ccw(loop):
    area2 = sum(x*v - y*u for (x,y),(u,v) in zip(loop, loop[1:] + loop[:1]))
    if area2 == 0:
        raise ValueError("degenerate contour")
    return loop if area2 > 0 else loop[::-1]
```

Confirm the body survives and the window stays empty. Preserve any point-ID
mapping when reversing. Other APIs can require opposite winding for holes.

**Inside-out lug nuts.** Check signed volume per closed, consistently wound
component in a right-handed frame. Valor's rounded hexagon ran clockwise.
Reverse the source contour and check again. For open panels inspect face
orientation from outside instead. For non-manifold rotors, look for a
duplicate annular cap first. Removing one resolved a reported 2,160 bad edges
per rotor. These are builder reports.
