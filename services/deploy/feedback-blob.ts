#!/usr/bin/env node
// Reads the screenshot and trace a report kept in D1 (no R2 bound, #1735) and writes them to files:
//   node deploy/feedback-blob.ts <report_id> [--out dir] [--db <d1 id>]
// A report row says where each blob went in r2_shot_key / r2_trace_key: `d1:<kind>/<id>` here, `skip:<reason>` dropped.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_FEEDBACK_D1_ID, parseCliArgs, runCfD1Query } from './hotspots.ts'

/** Runs a command and gives what it printed: `execFileSync`, or a test's own. */
export type RunCommand = (file: string, args: string[], options: object) => string
/** A row of `feedback_blobs` as the statements below ask for it. */
export interface BlobRow { kind: string; content_type: string; content_encoding: string | null; /** Its bytes. */ hex: string }
/** The part of hotspots.ts's `runCfD1Query` used here. The rows' columns are the statement's to say. */
type QueryBlobs = (dbId: string, sql: string, params: string[], options: { exec?: RunCommand }) => BlobRow[]

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

/** The rows of `feedback_blobs` for one report (optionally filtered by kind), with `bytes` as hex. */
export function fetchBlobRows(dbId: string, reportId: string, exec?: RunCommand | null, kind: string | null = null): BlobRow[] {
  const opts = exec ? { exec } : {}
  if (kind) {
    return (runCfD1Query as QueryBlobs)(
      dbId,
      'SELECT kind, content_type, content_encoding, hex(bytes) AS hex FROM feedback_blobs WHERE report_id = ? AND kind = ?',
      [reportId, kind],
      opts,
    )
  }
  return (runCfD1Query as QueryBlobs)(
    dbId,
    'SELECT kind, content_type, content_encoding, hex(bytes) AS hex FROM feedback_blobs WHERE report_id = ?',
    [reportId],
    opts,
  )
}

export function fileNameFor(reportId: string, row: Omit<BlobRow, 'hex'>) {
  if (row.kind === 'trace') return `${reportId}.trace.json${row.content_encoding === 'gzip' || row.content_type === 'application/gzip' ? '.gz' : ''}`
  return `${reportId}.shot.${EXT[row.content_type] ?? 'bin'}`
}

export function writeBlobs(reportId: string, rows: BlobRow[], outDir: string): string[] {
  mkdirSync(outDir, { recursive: true })
  return rows.map((row) => {
    const file = join(outDir, fileNameFor(reportId, row))
    writeFileSync(file, Buffer.from(String(row.hex), 'hex'))
    return file
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { command, flags } = parseCliArgs(process.argv.slice(2))
  const reportId = process.argv[2] === command ? command : ''
  if (!reportId || !/^[\w-]+$/.test(reportId)) {
    console.error('usage: node deploy/feedback-blob.ts <report_id> [--out dir] [--db <d1 id>]')
    process.exit(2)
  }
  const rows = fetchBlobRows(String(flags.db || process.env.FEEDBACK_D1_ID || DEFAULT_FEEDBACK_D1_ID), reportId)
  if (!rows.length) {
    console.error(`No blobs kept for ${reportId}: it is past 30 days, was too large, or R2 holds them (see its r2_*_key).`)
    process.exit(1)
  }
  for (const file of writeBlobs(reportId, rows, String(flags.out || '.'))) console.log(file)
}
