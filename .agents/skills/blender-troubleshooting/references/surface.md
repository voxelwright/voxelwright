# Broken highlights

Move a narrow strip reflection across the fault while keeping the camera
fixed. Compare the same sweep after the change. Builder-reported cases:

- **Kink at a panel join.** Sample corresponding points along both edges.
  Sharing the fender and apron boundary brought Hoshi's sampled separation
  below 0.01 mm. Check tangent direction separately. Denser tessellation
  exposed 26 collapsed triangles at the tips. Merge coincident tip samples
  and rebuild the fan, then check triangle areas.
- **Extra ridge around a flare.** Inspect a transverse section. Valor blended
  into the body with a Bézier transition, rounded the crown and rolled the
  inner flange. At a pinched bumper corner, the remedy was instead to cluster
  samples near the outer boundary.
- **Scalloped lug reflections.** Inspect a hub close-up. Valor changed coarse
  3.5 mm triangulation to adaptive spacing down to 0.69 mm, smoothed the
  recess profile and computed normals from surface derivatives.
- **Machining lines wander between brake slots.** If only the radial texture
  bends, inspect interpolation across long triangles. Interior samples at
  2.74 mm spacing straightened the mapping on that rotor.
