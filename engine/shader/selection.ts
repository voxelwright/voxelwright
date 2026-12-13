function oneLine(text: string) {
  return typeof text === 'string' && text.trim().length > 0 && !/[\r\n\v\f\u0085\u2028\u2029]/.test(text)
}

// Text proposals also work on handwritten WGSL and sources that don't yet parse.
// The caller still owns compilation, review, pixel checks and approval.
export function shaderSelection({ language, context, request, source, edit }: {
  language: 'vxshader' | 'wgsl'
  context: string
  request: string
  source: string
  edit: string
}) {
  const start = source.indexOf(edit)
  if (!oneLine(edit) || start < 0 || source.lastIndexOf(edit) !== start) {
    throw new Error('Select a unique, nonempty piece of one shader line')
  }
  const prompt = [
    language, context, request,
    `Return only the replacement for ${JSON.stringify(edit)} on one line, without fences or explanation. The host keeps the rest of the file.`,
    source,
  ].join('\n')
  return {
    prompt,
    candidate(current: string, answer: string) {
      if (current !== source) throw new Error('Shader changed. Make a new selection')
      if (!oneLine(answer)) {
        throw new Error('Return just the selected replacement on one line')
      }
      return source.slice(0, start) + answer + source.slice(start + edit.length)
    },
  }
}
