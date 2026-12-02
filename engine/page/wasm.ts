// Shared helpers for addressing WebAssembly linear memory safely from JS/TS (#398).
// Wasm `i32` exports arrive in JS as signed 32-bit integers, so pointers above 2 GiB
// are negative unless converted with `>>> 0`. Passing `ptr` as an argument to `wasmView`
// also ensures any memory-growing export is evaluated before `memory.buffer` is read.

/** Converts a signed wasm `i32` pointer to an unsigned 32-bit byte offset. */
export const wasmPtr = (ptr: number): number => ptr >>> 0

/** Creates a typed-array view into `memory.buffer` at unsigned offset `ptr >>> 0`. */
export const wasmView = <T extends ArrayBufferView>(
  Ctor: new (buffer: ArrayBuffer, byteOffset: number, length: number) => T,
  memory: WebAssembly.Memory,
  ptr: number,
  length: number,
): T => new Ctor(memory.buffer, ptr >>> 0, length)
