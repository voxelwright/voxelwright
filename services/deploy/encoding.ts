// Whether a client takes Brotli (#450, worker.ts): `br` listed with no q, or a q above 0 (`br;q=0` refuses it).
export const takesBrotli = (header: string | null | undefined): boolean => (header ?? '').split(',').some((part) => {
  const [name, ...params] = part.split(';').map((s: string) => s.trim().toLowerCase())
  const q = params.find((p: string) => p.startsWith('q='))
  return name === 'br' && (!q || Number(q.slice(2)) > 0)
})
