// Reads the city's junction graph and builds its router's tables off the page's thread (#704, junction-graph.ts
// `loadJunctionRouter`). Measuring sixteen landmarks four ways over the city's 47k edges takes about half a second
// and passes some 150 MB through the young generation; here that is this worker's, and the page's thread only adopts
// the arrays it is sent (transferred, not copied). One ask, one answer, then the page ends the worker.
import { JunctionRouter, junctionBuffers, loadJunctionGraph, type JunctionMakerAnswer, type JunctionMakerAsk } from './junction-graph.ts'

const me = self as unknown as Worker
me.onmessage = (e: MessageEvent<JunctionMakerAsk>) => {
  const { url, waitMs, opts } = e.data
  loadJunctionGraph(url, waitMs).then((graph) => {
    const tables = new JunctionRouter(graph, opts).tables()
    me.postMessage({ graph, tables } satisfies JunctionMakerAnswer, junctionBuffers(graph, tables))
  }, (err: unknown) => me.postMessage({ error: err instanceof Error ? err.message : String(err) } satisfies JunctionMakerAnswer))
}
