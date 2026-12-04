// Catalog storage stride 48 bytes. Unpack once before evaluating lights.
struct OemMaterial {
    baseColor: vec3f, roughness: f32,
    opticalLength: f32, coatRoughness: f32, metalCoat: u32, flopRG: u32,
    flopBPower: u32, tintRG: u32, tintBIridescence: u32, iorAnisotropy: u32,
}
struct OemMaterialPreset {
    baseColor: vec3f, metallic: f32, roughness: f32,
    coatWeight: f32, coatRoughness: f32, flopColor: vec3f, flopPower: f32,
    coatTint: vec3f, iridescence: f32, iridescenceThicknessNm: f32,
    iridescenceIor: f32, anisotropy: f32, gratingPeriodNm: f32,
}
fn unpackOem(m: OemMaterial) -> OemMaterialPreset {
    let mc = unpack2x16float(m.metalCoat);
    let bp = unpack2x16float(m.flopBPower);
    let bi = unpack2x16float(m.tintBIridescence);
    let ia = unpack2x16float(m.iorAnisotropy);
    return OemMaterialPreset(m.baseColor, mc.x, m.roughness, mc.y, m.coatRoughness,
        vec3f(unpack2x16float(m.flopRG), bp.x), bp.y,
        vec3f(unpack2x16float(m.tintRG), bi.x), bi.y, max(m.opticalLength, 0.0),
        ia.x, ia.y, max(-m.opticalLength, 0.0));
}
fn oemF(c: f32, f0: vec3f) -> vec3f {
    return f0 + (1.0-f0)*pow(clamp(1.0-c, 0.0, 1.0),5.0);
}
fn oemAxes(r: f32, a: f32) -> vec2f {
    let aspect = sqrt(1.0 - 0.995*abs(a));
    let axes = r*r*vec2f(1.0/aspect,aspect);
    return select(axes.yx,axes,a >= 0.0);
}
fn oemGgx(v: vec3f, l: vec3f, h: vec3f, axes: vec2f) -> f32 {
    let slope = vec3f(h.xy/axes,h.z);
    let s = dot(slope,slope);
    let sv = v.z + length(vec3f(v.xy*axes,v.z));
    let sl = l.z + length(vec3f(l.xy*axes,l.z));
    return l.z/(3.14159265*axes.x*axes.y*s*s*sv*sl);
}
fn oemInterference(opd: f32, ior: f32, f0: vec3f) -> vec3f {
    let w = 0.00628318531*opd;
    let s = cos(w*vec4f(1.6810,1.7953,2.2084,2.2399))
          * exp(-w*w*vec4f(0.0043278,0.0093046,0.0066121,0.0045282));
    let xyz = vec3f(dot(s.xw,vec2f(0.8463,0.1537)),s.yz);
    let fringe = vec3f(dot(xyz,vec3f(3.24045,-1.53714,-0.49853))/1.20478,
                       dot(xyz,vec3f(-0.96927,1.87601,0.04156))/0.94830,
                       dot(xyz,vec3f(0.05564,-0.20403,1.05723))/0.90884);
    let r = (ior-1.0)/(ior+1.0);
    let n = (1.0+sqrt(f0))/(1.0-sqrt(min(f0,vec3f(0.9999))));
    let amp = (1.0-r*r)*(n-ior)/(n+ior);
    return clamp(r*r + amp*amp + 2.0*r*amp*fringe,vec3f(0),vec3f(1));
}
// Local +X follows the tangent of the material, +Z the surface normal.
// Returns BRDF * N.L. Multiply by linear incident radiance.
fn oemReflect(m: OemMaterialPreset, v: vec3f, l: vec3f) -> vec3f {
    if min(v.z,l.z) <= 0.0 { return vec3f(0); }
    let h = normalize(v+l);
    let vh = clamp(dot(v,h),0.0,1.0);
    let color = mix(m.baseColor,m.flopColor,pow(1.0-vh,m.flopPower));
    let f0 = mix(vec3f(0.04),color,m.metallic);
    var f = oemF(vh,f0);
    if m.iridescence > 0.0 {
        var opd = 2.0*m.iridescenceThicknessNm*sqrt(m.iridescenceIor*m.iridescenceIor-1.0+vh*vh);
        if m.gratingPeriodNm > 0.0 { opd = 2.0*m.gratingPeriodNm*vh*length(h.xy); }
        f = mix(f,oemF(vh,oemInterference(opd,m.iridescenceIor,f0)),m.iridescence);
    }
    let base = oemGgx(v,l,h,oemAxes(m.roughness,m.anisotropy))*f
        + (1.0-f)*(1.0-m.metallic)*color*(l.z/3.14159265);
    if m.coatWeight == 0.0 { return base; }
    let dielectric = vec3f(0.04);
    var t = (1.0-m.coatWeight*oemF(v.z,dielectric))*(1.0-m.coatWeight*oemF(l.z,dielectric));
    if any(m.coatTint != vec3f(1)) {
        let path = 1.5*inverseSqrt(1.25+v.z*v.z) + 1.5*inverseSqrt(1.25+l.z*l.z);
        t *= pow(max(m.coatTint,vec3f(0.001)),vec3f(path*m.coatWeight));
    }
    return t*base + m.coatWeight*oemF(vh,dielectric)*oemGgx(v,l,h,vec2f(m.coatRoughness*m.coatRoughness));
}
