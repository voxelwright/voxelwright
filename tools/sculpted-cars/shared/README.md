# Shared Blender sculpt helpers

Curated, minimal Python helpers reusable across multiple vehicles (e.g., studio lighting/cameras, clean mesh/material utilities, glTF packing helpers).

Keep this folder strictly lean:
- Add a helper here only after reviewing a finished run's scripts and confirming it is genuinely vehicle-agnostic.
- Never place car-specific panel coordinates, brand names, or private reference paths here.
- Sculptors are pointed to this folder only when `.py` helper files exist here, as an optional read-only utility library.
