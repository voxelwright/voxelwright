// WebAssembly for tsconfig.node.json. Node has it, but its types are only in TypeScript's DOM library, which would also
// give Node code `document`. The parts the repository uses, as the DOM library declares them (#2877).
declare namespace WebAssembly {
  interface Module { readonly [Symbol.toStringTag]?: string }
  var Module: { prototype: Module; new (bytes: ArrayBufferView | ArrayBuffer): Module; exports(module: Module): { name: string; kind: string }[]; imports(module: Module): { module: string; name: string; kind: string }[] }
  interface Instance { readonly exports: Exports }
  var Instance: { prototype: Instance; new (module: Module, imports?: Imports): Instance }
  interface Memory { readonly buffer: ArrayBuffer; grow(delta: number): number }
  var Memory: { prototype: Memory; new (descriptor: { initial: number; maximum?: number; shared?: boolean }): Memory }
  interface Global { value: number | bigint }
  interface Table { readonly length: number; get(index: number): unknown }
  type ExportValue = Function | Global | Memory | Table
  type Exports = Record<string, ExportValue>
  type Imports = Record<string, Record<string, ExportValue | number>>
  function compile(bytes: ArrayBufferView | ArrayBuffer): Promise<Module>
  function instantiate(bytes: ArrayBufferView | ArrayBuffer, imports?: Imports): Promise<{ module: Module; instance: Instance }>
  function instantiate(module: Module, imports?: Imports): Promise<Instance>
  function validate(bytes: ArrayBufferView | ArrayBuffer): boolean
}
