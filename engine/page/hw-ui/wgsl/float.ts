// Integer-valued host numbers need a decimal point in WGSL float expressions.
export const floatLiteral = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n))
