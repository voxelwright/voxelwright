import { HW_KIND as K } from '../primitives.ts'

// Occlude covered surfaces during baking and relight the retained layers.
export const COVER_WGSL = /* wgsl */ `
@vertex fn vsCover(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32(v & 1u), f32(v >> 1u)) * 4.0 - 1.0, 0.0, 1.0);
}

@fragment fn wipe() -> Baked {
  return Baked(vec4f(0.0), vec4f(0.0));
}

// Conservative opaque-interior depth prepass for hw-ui-bake: writes the
// topmost guaranteed cov == 1 layer index so hardware Early-Z/HiZ rejects
// occluded panel and cavity pixels before shading begins.
@vertex fn vsOcclude(@builtin(vertex_index) vi: u32, p: PrimIn) -> @builtin(position) vec4f {
  let kind = p.info.x;
  let flags = p.info.y;
  let scale = max(p.state.z, 0.5);
  var ok = false;
  var insetX = max(p.shape.x, p.shape.y * 0.5) + 1.5;
  var insetY = insetX;
  // Unchamfered rounded rectangles keep sd <= -1.5 across the wider inscribed strip
  // (radius inset along the long axis, 1.5 px along the short axis), maximising HiZ rejection.
  if (p.shape.y <= 0.0) {
    let rIn = max(p.shape.x, 1.5) + 0.5;
    if (p.rect.z >= p.rect.w) { insetX = rIn; insetY = 1.5; }
    else { insetX = 1.5; insetY = rIn; }
  }
  if (kind == ${K.keycap}u || kind == ${K.aperture}u) {
    ok = true;
  } else if (kind == ${K.cavity}u) {
    if ((flags & 2048u) == 0u) {
      ok = true;
      if ((flags & 64u) != 0u) {
        let m = 32.5 * scale;
        if (p.shape.y <= 0.0) {
          insetX = max(insetX, select(p.shape.x, m, m >= p.shape.x));
          insetY = max(insetY, m);
        } else {
          insetX = max(insetX, m + p.shape.y * 0.5);
          insetY = insetX;
        }
      }
    }
  } else if (kind == ${K.panel}u) {
    if ((flags & (32u | 1024u | 4096u)) == 0u) { ok = true; }
  }
  let lo = max(p.rect.xy + vec2f(insetX, insetY), ceil(p.clip.xy) + vec2f(1.0));
  let hi = min(p.rect.xy + p.rect.zw - vec2f(insetX, insetY), floor(p.clip.zw) - vec2f(1.0));
  if (!ok || hi.x <= lo.x || hi.y <= lo.y) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  let corner = vec2f(f32(vi & 1u), f32((vi >> 1u) & 1u));
  let px = lo + corner * (hi - lo);
  let z = f32(p.info.w + 1u) / 2048.0;
  return vec4f(px.x * F.invTarget.x * 2.0 - 1.0, 1.0 - px.y * F.invTarget.y * 2.0, z, 1.0);
}

@fragment fn fsOcclude() -> Baked {
  return Baked(vec4f(0.0), vec4f(0.0));
}

fn shadeRetained(id: vec2u, surface: vec4f, diffuseLight: vec3f) -> vec4f {
  var rgb = surface.rgb;
  let optics = textureLoad(incident, id, 0);
  // Signed offsets span two wall thicknesses, premultiplied by coverage.
  let dir = (optics.xy - (128.0 / 255.0) * optics.ww) / 0.249;
  let slope = saturate(dot(dir, dir) * 8.0);
  if (optics.z > 0.0 || slope > 0.025) {
    let px = vec2f(id) + 0.5;
    let offset = dir * (28.0 * F.scale);
    var light = vec3f(0.0);
    if (optics.z > 0.0) {
      let energy = hwLuma(diffuseLight);
      // Strong daylight displaces the studio fill on the translucent
      // backing. The opaque legends, board, lamps and screws keep theirs.
      let sunlight = smoothstep(STUDIO_AMB, 0.34, energy * F.live.x);
      rgb *= 1.0 - 0.24 * sunlight * optics.z * (1.0 - slope);
      light = diffuseLight * (optics.z / (F.live.y + energy)) * (vec3f(0.038) + 0.24 * T.plate.rgb);
    }
    if (slope > 0.025) {
      let r = max(sceneAt(px - offset * 2.0), vec3f(0.0));
      light += r * (slope * 0.12 / (F.live.y + hwLuma(r)));
    }
    // Approximate linear mixing on the display-referred studio layer.
    rgb = sqrt(rgb * rgb + light * surface.a * (surface.a - min(rgb, vec3f(surface.a))));
  }
  return vec4f(rgb, surface.a);
}

// Main-swapchain retained composite (#1493): blends baked HUD plates straight into the
// primary swapchain over scissored cover boxes, avoiding a second full-screen WebGPU canvas.
@fragment fn fsCover(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let id = vec2u(pos.xy);
  let dims = textureDimensions(boardMap);
  if (any(id >= dims)) { return vec4f(0.0); }
  let surface = textureLoad(boardMap, id, 0);
  if (surface.a <= 0.0) { return surface; }
  let optics = textureLoad(incident, id, 0);
  var rgb = surface.rgb;
  let dir = (optics.xy - (128.0 / 255.0) * optics.ww) / 0.249;
  let slope = saturate(dot(dir, dir) * 8.0);
  if (optics.z > 0.0 || slope > 0.025) {
    var light = vec3f(0.0);
    if (optics.z > 0.0) {
      // Continuous half-pixel-offset bilinear probe averages a 2x2 HDR block smoothly
      // without 8x8 block snapping or double full-res fetches.
      let diffuseLight = max(sceneAt(pos.xy + vec2f(0.5, 0.5)), vec3f(0.0));
      let energy = hwLuma(diffuseLight);
      let sunlight = smoothstep(STUDIO_AMB, 0.34, energy * F.live.x);
      rgb *= 1.0 - 0.24 * sunlight * optics.z * (1.0 - slope);
      light = diffuseLight * (optics.z / (F.live.y + energy)) * (vec3f(0.038) + 0.24 * T.plate.rgb);
    }
    if (slope > 0.025) {
      let px = vec2f(id) + 0.5;
      let offset = dir * (28.0 * F.scale);
      let r = max(sceneAt(px - offset * 2.0), vec3f(0.0));
      light += r * (slope * 0.12 / (F.live.y + hwLuma(r)));
    }
    rgb = sqrt(rgb * rgb + light * surface.a * (surface.a - min(rgb, vec3f(surface.a))));
  }
  return vec4f(rgb, surface.a);
}
`
