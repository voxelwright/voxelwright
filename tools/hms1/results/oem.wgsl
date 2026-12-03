struct OemMaterial {
    baseColor: vec3f,
    metallic: f32,
    roughness: f32,
    coatWeight: f32,
    coatRoughness: f32,
    flopColor: vec3f,
    flopPower: f32,
}
const OEM_MATERIALS = array<OemMaterial, 10>(
    OemMaterial(vec3f(0.004874529, 0.0112153515, 0.01263353), 0.0, 0.123140685, 0.6126465, 0.606988, vec3f(0.0, 0.0, 0.0), 0.78063107), // Fine flake
    OemMaterial(vec3f(0.06717537, 0.0834307, 0.090241626), 0.39579833, 0.19216262, 0.5993778, 0.5155261, vec3f(0.16639145, 0.15411122, 0.14117315), 0.67631966), // Pearl flake
    OemMaterial(vec3f(0.01768913, 0.038302552, 0.0107130315), 0.0, 0.3454234, 0.32709473, 0.33939096, vec3f(0.01768913, 0.038302552, 0.0107130315), 1.0), // Military green wrap
    OemMaterial(vec3f(0.3674145, 0.36806765, 0.36660418), 1.0, 0.19444537, 0.0, 0.2, vec3f(0.3674145, 0.36806765, 0.36660418), 1.0), // Brushed alloy
    OemMaterial(vec3f(0.27797177, 0.01438662, 0.009527995), 0.0, 0.16229826, 0.10777335, 0.15552229, vec3f(0.27797177, 0.01438662, 0.009527995), 1.0), // Solid gloss
    OemMaterial(vec3f(0.5160059, 0.51870257, 0.5281876), 1.0, 0.07461059, 0.0, 0.2, vec3f(0.5160059, 0.51870257, 0.5281876), 1.0), // Chrome
    OemMaterial(vec3f(0.024, 0.022, 0.021), 0.0, 0.82, 0.0, 0.2, vec3f(0.024, 0.022, 0.021), 1.0), // Tire rubber
    OemMaterial(vec3f(0.032, 0.032, 0.032), 0.0, 0.65, 0.0, 0.2, vec3f(0.032, 0.032, 0.032), 1.0), // Black trim
    OemMaterial(vec3f(0.016, 0.014, 0.012), 0.0, 0.96, 0.0, 0.2, vec3f(0.016, 0.014, 0.012), 1.0), // Cabin liner
    OemMaterial(vec3f(0.0, 0.0, 0.0), 0.0, 0.07, 0.0, 0.2, vec3f(0.0, 0.0, 0.0), 1.0), // Glass reflection
);
