// Core types, source spans, diagnostics, AST, typed IR, graph projection, and buffer layout metadata
// for Voxelwright's bespoke shader language (#1527).

export interface SourcePos {
  readonly offset: number
  readonly line: number
  readonly col: number
}

export interface Span {
  readonly file?: string
  readonly start: SourcePos
  readonly end: SourcePos
}

export type DiagnosticSeverity = 'error' | 'warning'

export interface Diagnostic {
  readonly severity: DiagnosticSeverity
  readonly code: string
  readonly message: string
  readonly span: Span
  readonly hint?: string
}

export type ShaderStage = 'fragment' | 'compute' | 'vertex'
export type ScalarType = 'float' | 'unit' | 'bool'
export type VectorType = 'vec2' | 'vec3' | 'vec4'
export type ColorType = 'color'
export type ShaderType = ScalarType | VectorType | ColorType

export const SHADER_TYPES: readonly ShaderType[] = ['float', 'unit', 'bool', 'color', 'vec2', 'vec3', 'vec4'] as const

export interface RangeBound {
  readonly min: number
  readonly max: number
  readonly span: Span
}

export interface IdentNode {
  readonly name: string
  readonly span: Span
}

// ── AST ────────────────────────────────────────────────────────────────────

export interface TextureAst {
  readonly name: IdentNode
  readonly type: 'color' | 'unit'
  readonly filter: 'nearest' | 'linear'
  readonly span: Span
}

export interface TextureBinding extends Omit<TextureAst, 'name'> {
  readonly name: string
  readonly format: 'rgba8unorm-srgb' | 'r8unorm'
  readonly group: 1
  readonly binding: number
  readonly samplerBinding: number
}

export interface InputFieldAst {
  readonly name: IdentNode
  readonly type: ShaderType
  readonly typeSpan: Span
  readonly span: Span
}

export interface ParamFieldAst {
  readonly name: IdentNode
  readonly type: ShaderType
  readonly typeSpan: Span
  readonly range: RangeBound | null
  readonly defaultExpr: ExprAst
  readonly span: Span
}

export interface OutputFieldAst {
  readonly name: IdentNode
  readonly type: ShaderType
  readonly typeSpan: Span
  readonly span: Span
}

export interface FnParamAst {
  readonly name: IdentNode
  readonly type: ShaderType
  readonly typeSpan: Span
  readonly span: Span
}

export interface FnDeclAst {
  readonly calls: readonly IdentNode[]
  readonly name: IdentNode
  readonly params: readonly FnParamAst[]
  readonly returnType: ShaderType
  readonly returnTypeSpan: Span
  readonly body: readonly FnStmtAst[]
  readonly span: Span
}

export type FnStmtAst =
  | { readonly kind: 'let'; readonly name: IdentNode; readonly type: ShaderType | null; readonly typeSpan: Span | null; readonly init: ExprAst; readonly span: Span }
  | { readonly kind: 'return'; readonly value: ExprAst; readonly span: Span }

export interface LayerDeclAst {
  readonly calls: readonly IdentNode[]
  readonly name: IdentNode
  readonly guard: ExprAst | null
  readonly body: readonly LayerStmtAst[]
  readonly span: Span
}

export type LayerStmtAst =
  | { readonly kind: 'let'; readonly name: IdentNode; readonly type: ShaderType | null; readonly typeSpan: Span | null; readonly init: ExprAst; readonly span: Span }
  | { readonly kind: 'assign'; readonly target: IdentNode; readonly value: ExprAst; readonly span: Span }
  | { readonly kind: 'when'; readonly cond: ExprAst; readonly body: readonly LayerStmtAst[]; readonly span: Span }

export type UnaryOp = '-' | '!'
export type BinaryOp =
  | '+' | '-' | '*' | '/'
  | '==' | '!=' | '<' | '<=' | '>' | '>='
  | '&&' | '||'

export type ExprAst =
  | { readonly kind: 'number'; readonly value: number; readonly raw: string; readonly span: Span }
  | { readonly kind: 'bool'; readonly value: boolean; readonly span: Span }
  | { readonly kind: 'ident'; readonly name: string; readonly span: Span }
  | { readonly kind: 'unary'; readonly op: UnaryOp; readonly operand: ExprAst; readonly span: Span }
  | { readonly kind: 'binary'; readonly op: BinaryOp; readonly left: ExprAst; readonly right: ExprAst; readonly span: Span }
  | { readonly kind: 'call'; readonly callee: IdentNode; readonly args: readonly ExprAst[]; readonly span: Span }
  | { readonly kind: 'member'; readonly object: ExprAst; readonly field: IdentNode; readonly span: Span }
  | { readonly kind: 'if_expr'; readonly cond: ExprAst; readonly thenExpr: ExprAst; readonly elseExpr: ExprAst; readonly span: Span }

export interface FunctionImport {
  readonly name: IdentNode
  readonly path: string
  readonly pathSpan: Span
  readonly span: Span
}

export interface ShaderAst {
  readonly imports: readonly FunctionImport[]
  readonly name: IdentNode
  readonly inputGroupName: IdentNode | null
  readonly textures: readonly TextureAst[]
  readonly inputs: readonly InputFieldAst[]
  readonly params: readonly ParamFieldAst[]
  readonly outputs: readonly OutputFieldAst[]
  readonly functions: readonly FnDeclAst[]
  readonly layers: readonly LayerDeclAst[]
  readonly span: Span
}

// ── Typed IR ───────────────────────────────────────────────────────────────

export type ConstValue =
  | { readonly kind: 'scalar'; readonly value: number }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'vec'; readonly values: readonly number[] }

export type TypedExpr =
  | { readonly kind: 'sample'; readonly texture: TextureBinding; readonly uv: TypedExpr; readonly level: TypedExpr | null; readonly type: 'color' | 'unit'; readonly span: Span }
  | { readonly kind: 'number'; readonly value: number; readonly type: 'float' | 'unit'; readonly span: Span }
  | { readonly kind: 'bool'; readonly value: boolean; readonly type: 'bool'; readonly span: Span }
  | { readonly kind: 'var'; readonly name: string; readonly scope: 'input' | 'param' | 'output' | 'local' | 'fn_param'; readonly type: ShaderType; readonly span: Span }
  | { readonly kind: 'unary'; readonly op: UnaryOp; readonly operand: TypedExpr; readonly type: ShaderType; readonly span: Span }
  | { readonly kind: 'binary'; readonly op: BinaryOp; readonly left: TypedExpr; readonly right: TypedExpr; readonly type: ShaderType; readonly span: Span }
  | { readonly kind: 'builtin'; readonly name: string; readonly args: readonly TypedExpr[]; readonly type: ShaderType; readonly span: Span }
  | { readonly kind: 'call_fn'; readonly name: string; readonly args: readonly TypedExpr[]; readonly type: ShaderType; readonly span: Span }
  | { readonly kind: 'member'; readonly object: TypedExpr; readonly field: string; readonly type: ShaderType; readonly span: Span }
  | { readonly kind: 'if_expr'; readonly cond: TypedExpr; readonly thenExpr: TypedExpr; readonly elseExpr: TypedExpr; readonly type: ShaderType; readonly span: Span }

export type TypedFnStmt =
  | { readonly kind: 'let'; readonly name: string; readonly type: ShaderType; readonly init: TypedExpr; readonly span: Span }
  | { readonly kind: 'return'; readonly value: TypedExpr; readonly span: Span }

export interface TypedFn {
  readonly calls?: readonly IdentNode[]
  readonly name: string
  readonly params: readonly { readonly name: string; readonly type: ShaderType; readonly span: Span }[]
  readonly returnType: ShaderType
  readonly body: readonly TypedFnStmt[]
  readonly span: Span
}

export type TypedLayerStmt =
  | { readonly kind: 'let'; readonly name: string; readonly type: ShaderType; readonly init: TypedExpr; readonly span: Span }
  | { readonly kind: 'assign'; readonly target: string; readonly type: ShaderType; readonly value: TypedExpr; readonly span: Span }
  | { readonly kind: 'when'; readonly cond: TypedExpr; readonly body: readonly TypedLayerStmt[]; readonly span: Span }

export interface TypedLayer {
  readonly calls?: readonly IdentNode[]
  readonly name: string
  readonly guard: TypedExpr | null
  readonly body: readonly TypedLayerStmt[]
  readonly readsInputs: readonly string[]
  readonly readsParams: readonly string[]
  readonly readsOutputs: readonly string[]
  readonly writesOutputs: readonly string[]
  readonly span: Span
}

export interface InputFieldIr {
  readonly name: string
  readonly type: ShaderType
  readonly span: Span
}

export interface ParamFieldIr {
  readonly name: string
  readonly type: ShaderType
  readonly range: RangeBound | null
  readonly defaultExpr: TypedExpr
  readonly defaultValue: ConstValue
  readonly span: Span
}

export interface OutputFieldIr {
  readonly name: string
  readonly type: ShaderType
  /** True when an input has the same name and type so the output initializes from that input. */
  readonly initializedFromInput: boolean
  readonly span: Span
}

// ── Host-shareable GPU Struct Layout ───────────────────────────────────────

export interface LayoutField {
  readonly name: string
  readonly type: ShaderType
  readonly wgslType: string
  readonly byteOffset: number
  readonly byteSize: number
  readonly align: number
  readonly wordOffset: number
  readonly components: number
}

export interface StructLayout {
  readonly fields: readonly LayoutField[]
  readonly byteSize: number
  readonly wordSize: number
  readonly align: number
}

export interface ShaderIr {
  readonly name: string
  readonly textures: readonly TextureBinding[]
  readonly inputs: readonly InputFieldIr[]
  readonly params: readonly ParamFieldIr[]
  readonly outputs: readonly OutputFieldIr[]
  readonly functions: readonly TypedFn[]
  readonly layers: readonly TypedLayer[]
  readonly inputLayout: StructLayout
  readonly paramLayout: StructLayout
  readonly outputLayout: StructLayout
  readonly span: Span
}

// ── Graph Projection (for future visual/NL editing) ────────────────────────

export interface ShaderGraphNode {
  readonly id: string
  readonly texture?: TextureBinding
  readonly kind: 'texture' | 'input' | 'param' | 'function' | 'layer' | 'output'
  readonly label: string
  readonly type?: ShaderType
  readonly defaultValue?: ConstValue
  readonly range?: { readonly min: number; readonly max: number } | null
  readonly guarded?: boolean
  readonly span: Span
}

export interface ShaderGraphEdge {
  readonly callSite?: Span
  readonly from: string
  readonly to: string
  readonly channel: string
}

export interface ShaderGraph {
  readonly shader: string
  readonly nodes: readonly ShaderGraphNode[]
  readonly edges: readonly ShaderGraphEdge[]
}

export type CompileResult =
  | {
      readonly ok: true
      readonly ir: ShaderIr
      readonly wgsl: string
      readonly graph: ShaderGraph
      readonly diagnostics: readonly Diagnostic[]
    }
  | {
      readonly ok: false
      readonly ir: null
      readonly wgsl: null
      readonly graph: null
      readonly diagnostics: readonly Diagnostic[]
    }
