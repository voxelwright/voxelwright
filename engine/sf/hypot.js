// What `Math.hypot` is in the bundled page (lengths.mjs). V8 calls the built-in one with every number boxed on the heap and
// its answer too: 60 bytes and 14 ns a call, and a frame of the game asks for thousands of lengths. This one is inlined and
// makes no garbage: 1 ns. (The built-in one also keeps clear of overflow, past 1e154. Nothing here is that long.)
export function __vwHypot(a = 0, b = 0, c = 0, d = 0) {
  let sum = a * a + b * b + c * c + d * d
  for (let i = 4; i < arguments.length; i++) sum += arguments[i] * arguments[i]
  return Math.sqrt(sum)
}
