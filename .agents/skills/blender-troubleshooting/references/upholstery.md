# Folded seams or invalid seat tangents

**Self-intersections at a rolled edge.** Inspect the inset contour before
sweeping. For each straight edge of length L, let s be the length lost along
its original direction after a unit inward mitre offset. For shrinking edges
(s > 0), Valor limited the radius to the smallest L/s times 0.92 and at most
0.993 times panel thickness. Reject empty or split insets. Distant edges can
still collide. For piping, resample the centerline uniformly by arc length,
smooth tight returns and restore the endpoints before sweeping. Check the
actual triangles again. The builder reported 39 affected objects dropping to
zero across both repairs.

**GLB validator flags `ACCESSOR_VECTOR3_NON_UNIT`.** Trace the accessor to
its primitive and confirm it's a tangent. On Valor's upper seat bridge, keep
the join ring and use its incoming slope for the first cubic Bézier handle.
Loft to the elliptical crown with a second handle following the crown.
Keep ring samples in angular order. Use cumulative distance around the join
for U and loft progress for V, carrying U to the full perimeter at the closing
UV seam. Normalize the cross product of circumferential and longitudinal
derivatives, check orientation and match the last row to the crown normals.

Re-export and rerun the glTF validator. Saved reports show 16 non-unit errors
initially and zero errors at delivery. The builder identified the seat
tangents. Several changes landed between those runs.
