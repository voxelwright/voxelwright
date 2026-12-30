// @ts-nocheck
// Keep the native tool private to the offline pipeline. Cargo checks freshness
// (also across worktrees and concurrent runs) and never needs the network.
import { spawn } from 'node:child_process'
import { availableParallelism, endianness } from 'node:os'
import { fileURLToPath } from 'node:url'

export async function filterSource({ positions, normals, indices, classes, fair, midZ = 0, workers = availableParallelism() }) {
  const n = classes.length
  if (endianness() !== 'LE' || !(positions instanceof Float32Array) || !(normals instanceof Float32Array) ||
      !(classes instanceof Uint8Array) || positions.length !== n * 3 || normals.length !== n * 3) throw new Error('invalid source-fair buffers')
  const { graph, ball } = fair
  const params = [n, indices.length, graph.iterations, graph.sigmaDeg, ball.cell, ball.radius, ball.sigmaDeg, ball.passes, ball.tangentShare, workers, midZ]
  if (!params.every(Number.isFinite) || !Number.isInteger(graph.iterations) || !Number.isInteger(ball.passes)) throw new Error('invalid fairing settings')
  const proc = spawn('cargo', ['run', '--quiet', '--release', '--locked', '--offline', '--manifest-path', 'car-fair/Cargo.toml',
    '--target-dir', 'target/car-fair', '--', ...params.map(String)], { cwd: fileURLToPath(new URL('../core', import.meta.url)) })
  const output = new Float32Array(n * (midZ ? 6 : 3)), bytes = Buffer.from(output.buffer)
  let count = 0, stderr = '', pipeError: Error
  proc.stderr.setEncoding('utf8').on('data', (s) => { stderr += s })
  proc.stdin.on('error', (e) => { pipeError = e })
  proc.stdout.on('data', (chunk) => { chunk.copy(bytes, count); count += chunk.length })
  const done = new Promise<void>((resolve, reject) => {
    proc.on('error', reject)
    proc.on('close', (code) => {
      if (code !== 0 || pipeError || count !== bytes.length) reject(new Error(`car-fair exited ${code}: ${stderr || pipeError || 'truncated output'}`))
      else resolve()
    })
  })
  for (const data of [indices instanceof Uint32Array ? indices : Uint32Array.from(indices), classes, positions, normals]) {
    proc.stdin.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
  }
  proc.stdin.end()
  await done
  return { normals: output.subarray(0, n * 3), positions: midZ ? output.subarray(n * 3) : null, log: stderr.trim() }
}
