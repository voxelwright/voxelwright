#!/usr/bin/env node
// One queue per machine for heavy jobs (#584): bakes, captures, mask cuts, splits, fairs.
//
// Lanes used to wrap each heavy step in `flock ~/.village/heavy.lock`, and every workbench daemon held one of the
// machine's two GPU turns (engine/test/kit.mjs `turn`) for its whole life. A bake took 107-118 s of work and up to
// 1,223 s of wall-clock; three idle daemons from one lane held both turns and another lane's captures timed out.
//
// There is no service to keep up. Each job is a ticket file (`~/.village/heavy/tickets/`), ordered by priority, then
// by when it came; its runner (a detached process, so a lane's shell timing out never stops the job) waits until it is
// first in line, then runs the job under `flock ~/.village/heavy.lock` itself, so lanes not yet on the queue still
// exclude against it. A GPU job takes a GPU turn first and lends it to what it runs (ENGINE_TURN), so its workbench
// daemon never waits on one. While every turn is held elsewhere a GPU job keeps its place and lets the jobs behind it
// run; first in line with a turn free, its runner takes the turn and then waits for the lock (giving the turn back
// after 20 minutes without it), since daemons outside the queue take turns without the lock. Every job:
//   - runs this worktree's own code in a fresh process (a bake never goes to a daemon; a capture's daemon is its own,
//     with a state file of the job's, started and stopped by the job);
//   - has its temp files under ~/.cache/vw-heavy/<id>/tmp (TMPDIR), as /tmp is a 16 GB tmpfs. That folder is removed when
//     the job succeeds or a scan yields; of a job that failed or was cancelled, the `*.log` files directly in it are kept
//     (the 20 newest that are not empty, each trimmed as its output is) until the job's folder goes after three days;
//   - is stopped by process number with everything it started, whatever way it ends;
//   - is logged (`~/.village/heavy/log.jsonl`): checkout HEAD, scheduling flags and reservations, place in line,
//     wait, run time, peak memory and exit code;
//   - is one command with its host (this machine today) and the files it reads and writes named in its record
//     (`--input`/`--output`, and a bake's or a capture's own from its arguments), so it can be moved to another host.
//
//   node engine/heavy.ts submit <kind> [--prio high|normal|low] [--label <text>] [--vram <mb>] [--ram <mb>] [--cwd <dir>] [--exclusive | --alone] [--input <path>]... [--output <path>]... [--] <args...>
//   node engine/heavy.ts wait <id> [--max <seconds>] [--full]   # exit 124: still queued or running, wait again; --full: the whole output, not its last 40 lines
//   node engine/heavy.ts <kind> [...] [--max <seconds>] [--full] [--] <args...>   # submit and wait; the last two as for `wait`, and not for `submit`
//   node engine/heavy.ts status [--last <n>] [--json]
//   node engine/heavy.ts stats [--since <dur>] [--json]   # queue history and live jobs (default 1h, e.g. 30m, 2.5h, 7d, all)
//   node engine/heavy.ts overlap <id> [--json]            # which jobs ran beside it, and for how long
//   node engine/heavy.ts overlap --from <time> [--to <time>] [--class gpu|cpu] [--json]   # which jobs ran in a window of wall-clock time (<time>: ISO-8601 with timezone, epoch ms, -10m, now; --to is now unless given)
//   node engine/heavy.ts wait-vram <mb> [--streak <n>] [--interval <sec>] [--max <sec>] [--json]   # before submitting: until the card has that much free, outside the queue
//   node engine/heavy.ts cancel <id> [--reason <text>]  # the reason is logged, and said to who waits for the job
//   node engine/heavy.ts config [overlap on|off | gpu-slots <n> | cpu-slots <n> | vram-headroom <mb> | ram-headroom <mb>]
//   node engine/heavy.ts help [<command>|<kind>]          # also <command> --help or -h; one after the job's own command, or after --, is the job's
//
// `status`, and `wait` while it waits, say why each waiting job has not begun, by the rules it is held back by, and
// which jobs behind it could start now if it were not in line (`blockedReadyBehind`). `submit` says on stderr when a
// `--ram` is more than there is to give now, or far over its kind's guess with no run of its label to go by.
// `wait` also says when a GPU job shared the card with others of the queue, as its timings may then be off, and what
// builds and tests from outside the queue ran beside an `--exclusive` or `--alone` job, and what GPU memory processes
// outside the queue held during a GPU job. The first GPU job never waits for GPU memory: `wait-vram` does, holding nothing.
//
// A job starts beside others only while the machine has the main memory for it: what `--ram` says, else the most it
// took in the last three runs of the same command (`ramCommandKey`) under the same label, else its kind's guess. Three browsers each with a city in them
// starved each other on a 32 GB machine while the card stood at 30%, so lanes took the whole card with `--exclusive`.
//
// `--exclusive` keeps the job's own class (GPU or CPU) to itself, `--alone` the whole queue: for what is timed, or
// breaks beside another job for a reason that is not memory. A job that only needs memory says how much instead.
//
// Kinds: bake (workbench.ts bake --offline), capture (workbench.ts run), cut (sf/hero-mask-draft.mjs), fair
// (sf/source-fair.ts) take that script's arguments; split, cpu, gpu and ml take a whole command.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, appendFileSync, closeSync, constants, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** What a job runs on: jobs of one class share its slots. */
export type JobClass = 'cpu' | 'gpu'
/** A kind of job: see `KINDS`. `argv` is the command it runs, from what was given after the kind. */
export interface Kind { cls: JobClass; vramMb: number; ramMb: number; argv: (args: string[]) => string[] }
/** Files a job reads or writes: see `jobFiles`. `files`: each of a folder's own. `sha256` is null where there is nothing. */
export interface JobFile { path: string; equal: 'byte' | 'content' | 'pixels'; asset?: string; sha256?: string | null; files?: { path: string; sha256: string }[] }
/** A process, and when it started (`procStart`), null where that is not known. */
interface Process { pid: number; start: string | null }
/** What a job needs of a host: see `requirements`. */
interface Requirements { node: string; webgpu: boolean; peakRamMb: number | null }
/** Where a job's `ramMb` came from: `--ram`, what runs of its command and label took before, or its kind's guess. */
export type RamSource = 'flag' | 'history' | 'default'
/** A job that is waiting or runs, as its ticket file has it. Times are ms since 1970. What is optional comes as the job goes on, or is not in the ticket of an older heavy.ts. */
export interface Ticket {
  id: string; kind: string; cls: JobClass; label: string
  /** Higher goes first (`PRIO`). */ prio: number
  /** The memory it is taken to need, MB. */ vramMb?: number; ramMb?: number; ramSource?: RamSource
  exclusive: boolean; alone: boolean
  host?: string; dataRoot?: string; requires?: Requirements
  /** The checkout whose heavy.ts it was submitted with, the commit of the code it runs (`submit`), the folder it runs in, and its command. */ worktree: string; gitHead?: string | null; cwd: string; argv: string[]
  inputs?: JobFile[]; outputs?: JobFile[]
  /** Completed portions of a cooperative CPU scan. submitted below orders the current portion, even in old runners. */
  slices?: { submitted: number; lockAsked: number; started: number; ended: number }[]
  submitted: number; state: 'waiting' | 'running'; attempts?: number
  /** How many of its line were before it when it came. */ positionAtSubmit?: number
  /** Its runner, the process inside the lock, and the job's own number. */ runner?: Process; exec?: Process | null; jobPid?: number
  /** The `flock` its runner started, which waits for heavy.lock and then holds it: it outlives a runner that is killed. */ locker?: Process | null
  /** When its runner took a GPU turn, asked for heavy.lock and had it, and when the job had its turn. */
  turnTaken?: number | null; lockAsked?: number; started?: number | null; turnAt?: number | null
  peakRssMb?: number; peakRamMb?: number
  /** Of an `--alone` or `--exclusive` job: the most that builds and tests outside the queue held and how many there were while it ran, their names (`OutsideQueueSummary`), and the highest 1-minute load. */
  outsidePeakMb?: number; outsidePeakCount?: number; outsideLabels?: string[]; loadMax?: number
  /** Of a GPU job: the most GPU memory that processes outside the queue held while it ran, how many there were, and their names (`OutsideGpuSummary`). */
  outsideVramPeakMb?: number; outsideGpuCount?: number; outsideGpuLabels?: string[]
}
/** What a job's record says of work outside the queue: see `outsideNoiseNote`. */
export type OutsideNoise = Partial<Pick<Ticket, 'alone' | 'exclusive' | 'outsidePeakMb' | 'outsidePeakCount' | 'outsideLabels' | 'loadMax'>>
/** What a GPU job's record says of GPU memory held outside the queue: see `outsideGpuNote`. */
export type OutsideGpu = Pick<Ticket, 'outsideVramPeakMb' | 'outsideGpuCount' | 'outsideGpuLabels'>
/** Older log lines predate the scheduling fields and checkout revision. */
type NewEntry = ReturnType<typeof logJob>
type Metadata = 'alone' | 'exclusive' | 'ramMb' | 'vramMb' | 'gitHead' | 'ramSource' | 'outsidePeakMb' | 'outsidePeakCount' | 'outsideLabels' | 'loadMax' | 'cancelReason' | keyof OutsideGpu
export type LogEntry = Omit<NewEntry, Metadata> & Partial<Pick<NewEntry, Metadata>>
/** The queue's settings (config.json). */
export type Config = typeof DEFAULT_CONFIG
/** GPU memory, and main memory, MB. `utilPct` is how busy the whole card is, null where it does not say. */
export interface Vram { freeMb: number; totalMb: number; usedMb: number; utilPct?: number | null }
export interface Ram { freeMb: number }
/** What main memory leaves for a job not begun, MB: see `ramBudget`. */
export interface RamBudget { freeMb: number; headroomMb: number; reservedToComeMb: number; availableForNewMb: number }
/** What each running job was last seen to hold, MB, as its ram.json had it (undefined before the first), all read at one time: see `readHeldRam`. */
export type HeldRam = Map<string, number | null | undefined>
/** What the runner of a waiting job sees of the machine as it decides: see `lookAround`. `vram` is null for a CPU job. */
export interface WaitContext {
  gpuFree?: boolean; vram?: Vram | null; ram?: Ram | null; now?: number; heldRam?: HeldRam
  /** A lane on flock waits for heavy.lock, which running jobs share: none joins them. */ legacyWaits?: boolean
  /** Who holds the GPU turns, to name them. */ gpuTurns?: { pid: number | null; what: string }[]
}
/** Who holds heavy.lock or waits for it. `queue`: a job of this queue. */
interface LockHolder { pid: number; mode: 'shared' | 'exclusive'; what: string; queue: boolean }
/** A GPU turn as engine/test/kit.mjs `turn` gives it: called, it goes back. `env` tells a process that it is lent the turn. */
interface Turn { (): void; env?: NodeJS.ProcessEnv }
interface TurnKit { turn: (how: { mine: boolean }) => Promise<Turn> }
/** What is read of a turn's lease (kit.mjs writes it whole), of a workbench daemon's state file, and of a baked asset's record. */
interface Lease { pid?: number; since: number; renewed?: number; leaseMs: number; maxMs?: number; what?: string }
/** A GPU turn that is held. `pid` is null in the moment between the folder being made and its holder saying who it is. */
export interface GpuTurn { turn: string; pid: number | null; since: number | null; what: string }
/** Why kit.mjs would take a turn back from who has it. */
export type StaleGpuTurnReason = 'dead' | 'pid-reused' | 'expired' | 'max-hold' | 'abandoned'
/** A GPU turn still on disk that nobody holds any more: the next to ask for a turn takes it back. A time nobody gave is null. */
export interface StaleGpuTurn extends GpuTurn { renewed: number | null; leaseMs: number | null; maxMs: number | null; reason: StaleGpuTurnReason }
/** A turn's folder as it was read, before anything is made of it. A time is null where there is no such file. */
export interface GpuTurnEntry { turn: string; pid: number | null; pidMtimeMs: number | null; dirMtimeMs: number | null; lease: Lease | null }
interface Daemon { pid?: number; serverPid?: number }
interface Sidecar { url?: string }
interface AssetRecord { heroMesh?: Sidecar; heroLod1?: Sidecar; heroSurfaceMask?: Sidecar; heroSubMeshes?: ({ descriptor?: Sidecar } | null)[] }
/** What a job is submitted with beside its arguments: the flags at the head of this file. */
interface SubmitOptions {
  prio?: string; label?: string; vramMb?: number | null; ramMb?: number | null; exclusive?: boolean; alone?: boolean
  cwd?: string; inputs?: string[]; outputs?: string[]; assetId?: string | null
}
/** The queue's own flags as they were typed. */
export interface HeavyFlags {
  prio?: string; label?: string; max?: string; last?: string; vram?: string; ram?: string; cwd?: string
  inputs?: string[]; outputs?: string[]; json?: boolean; full?: boolean; exclusive?: boolean; alone?: boolean; help?: boolean
}

const SELF = fileURLToPath(import.meta.url)
const WORKTREE = resolve(dirname(SELF), '..')
/** The machine's data root (VW_DATA_ROOT, else ~/.village): the queue's tickets, log and heavy.lock live under it. */
export const DATA_ROOT = resolve(process.env.VW_DATA_ROOT || join(homedir(), '.village'))
export const HEAVY_HOME = join(DATA_ROOT, 'heavy')
export const LEGACY_LOCK = join(DATA_ROOT, 'heavy.lock')
export const JOBS_ROOT = join(homedir(), '.cache', 'vw-heavy')
const TICKETS = join(HEAVY_HOME, 'tickets')
const LOG = join(HEAVY_HOME, 'log.jsonl')
const CONFIG = join(HEAVY_HOME, 'config.json')
/** engine/test/kit.mjs's GPU turns, always under ~/.village whatever the data root. */
const TURNS_DIR = join(homedir(), '.village', 'engine', 'turns')
/** Exit code of an attempt that could not have a GPU turn in time: the lock is given back and the job tried again. */
const RETRY = 75
/**
 * How long a GPU job holding a turn waits for heavy.lock before it gives the turn back and tries again (seconds): as
 * long as kit.mjs waits for a turn. Shorter sends it behind every lane that came to the lock since (one gave up at 10
 * minutes while lanes on flock took the lock in turn).
 */
const LOCK_WAIT_WITH_TURN = 1200
/** How long a job's process waits for its runner to note its flock (ms): a runner that is stopped is not to keep heavy.lock from everyone. */
const LOCKER_WAIT_MS = 5000
/** Exit code of `wait` that stopped waiting while the job goes on. */
export const STILL_GOING = 124
const PRIO: Record<string, number> = { high: 1, normal: 0, low: -1 }
/** Where jobs run. Only this machine today; the field is there so another host can be named later. */
export const LOCAL_HOST = hostname()
/** The value a script's `--name` flag has in `args`, or undefined. */
const valueOf = (args: string[], name: string) => { const i = args.indexOf(`--${name}`); if (i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) return args[i + 1]; return args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) }
/**
 * The files a job reads and writes: those named on submit (`--input`, `--output`) and, for the kinds the queue knows,
 * those in their own arguments. Each is `{ path, equal, asset? }`: an absolute path, how a copy made elsewhere counts as
 * the same (`byte`; `content`, a bake's records compared as data, as ~/.cache/vw-hosts/cmpbake.mjs does; `pixels`, a
 * capture's frames), and for a folder of baked assets the id whose files are meant. Their sha256 are filled in as the
 * job starts (inputs) and ends (outputs). A job record names them so it never depends on a shared working folder or
 * on what an earlier job left without saying so: a capture's inputs are the bake's record, sidecars and provenance.
 */
export function jobFiles(kind: string, args: string[], { inputs = [], outputs = [], assetId = null }: Pick<SubmitOptions, 'inputs' | 'outputs' | 'assetId'> = {}, cwd = process.cwd()) {
  const at = (path: string | undefined, equal: JobFile['equal'], asset?: string | null): JobFile | null => (path ? { path: resolve(cwd, path), equal, ...(asset ? { asset } : {}) } : null)
  const ins = inputs.map((p) => at(p, 'byte')), outs = outputs.map((p) => at(p, 'byte'))
  const assets = join(WORKTREE, '.voxelwright', 'workbench', 'assets')
  if (kind === 'bake') {
    const glb = args.find((a, i) => !a.startsWith('--') && (i === 0 || !args[i - 1].startsWith('--') || ['--hero-only', '--no-cache', '--no-provenance', '--swap', '--offline'].includes(args[i - 1])))
    ins.push(at(glb, 'byte'), at(valueOf(args, 'masks'), 'byte'))
    outs.push(at(valueOf(args, 'out-dir') ?? assets, 'content', valueOf(args, 'id')))
  }
  if (kind === 'capture') {
    ins.push(at(valueOf(args, 'workbench-dir') ?? assets, 'content', assetId), at(valueOf(args, 'refs'), 'byte'), at(valueOf(args, 'glb'), 'byte'))
    outs.push(at(valueOf(args, 'out'), 'pixels'))
  }
  const seen = new Set<string>()
  // (None that is null is let through.)
  const uniq = (list: (JobFile | null)[]) => list.filter((e) => e && !seen.has(`${e.path}|${e.asset ?? ''}`) && seen.add(`${e.path}|${e.asset ?? ''}`)) as JobFile[]
  return { inputs: uniq(ins), outputs: uniq(outs) }
}

/** A baked asset's own files in `dir`: its record, provenance and every sidecar the record names. */
export function assetFiles(dir: string, id: string) {
  const files = [`${id}.json`, `${id}.prov.json`, `${id}.prov.bin`]
  const record = readJson<AssetRecord>(join(dir, `${id}.json`))
  for (const d of [record?.heroMesh, record?.heroLod1, record?.heroSurfaceMask, ...(record?.heroSubMeshes ?? []).map((s) => s?.descriptor)]) if (d?.url) files.push(d.url)
  return files.map((f) => join(dir, f)).filter((f) => existsSync(f))
}
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
/** Fills in an entry's sha256: a file's own, or for a folder each file's (`files`) and one over their list; null if missing. */
export function hashEntry(entry: JobFile): JobFile {
  const out = { ...entry, sha256: null }
  try {
    if (!existsSync(entry.path)) return out
    if (!statSync(entry.path).isDirectory()) return { ...out, sha256: sha256(entry.path) }
    const list = entry.asset ? assetFiles(entry.path, entry.asset) : []
    if (!entry.asset) {
      const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile() && list.length < 5000) list.push(p) } }
      walk(entry.path)
    }
    const files = list.sort().map((p) => ({ path: relative(entry.path, p), sha256: sha256(p) }))
    return { ...out, files, sha256: createHash('sha256').update(files.map((f) => `${f.sha256}  ${f.path}\n`).join('')).digest('hex') }
  } catch { return out }
}
/** What a job needs of a host: Node 24 or newer, hardware WebGPU for a GPU job, and the memory its kind last took here. */
const requirements = (kind: string, label: string, cls: JobClass): Requirements => {
  const like = readLog().filter((e) => e.kind === kind && e.peakRssMb && e.code === 0)
  const same = like.filter((e) => e.label === label)
  return { node: '>=24', webgpu: cls === 'gpu', peakRamMb: (same.at(-1) ?? like.at(-1))?.peakRssMb ?? null }
}
const node = process.execPath
const script = (rel: string) => (args: string[]) => [node, join(WORKTREE, rel), ...args]
/** Default concurrency and memory safety settings. The slots are a ceiling: free memory decides how many of them fill. */
export const DEFAULT_CONFIG = { overlap: true, gpuSlots: 3, cpuSlots: 2, vramHeadroomMb: 2048, ramHeadroomMb: 2048 }
/** Grace window after a GPU job starts during which its declared vramMb is reserved on top of nvidia-smi free VRAM. */
const VRAM_GRACE_MS = 30_000
/** Once a memory-blocked job waits this long, stop backfilling smaller jobs ahead of it so memory drains. */
const VRAM_STARVE_MS = 120_000

/**
 * What each kind runs (paths in this worktree, so a job runs the submitting checkout's code), on which class, and the
 * main memory it is taken to need until a run of its command and label has been measured (one page with the city in it: 5 GB).
 */
export const KINDS: Record<string, Kind> = {
  bake: { cls: 'cpu', vramMb: 0, ramMb: 3072, argv: (args) => [...script('engine/sf/workbench.ts')(['bake', ...args]), '--offline'] },
  capture: { cls: 'gpu', vramMb: 1536, ramMb: 5120, argv: (args) => script('engine/sf/workbench.ts')(['run', ...args]) },
  fair: { cls: 'cpu', vramMb: 0, ramMb: 3072, argv: script('engine/sf/source-fair.ts') },
  split: { cls: 'cpu', vramMb: 0, ramMb: 3072, argv: (args) => args },
  cpu: { cls: 'cpu', vramMb: 0, ramMb: 3072, argv: (args) => args },
  gpu: { cls: 'gpu', vramMb: 1536, ramMb: 5120, argv: (args) => args },
  ml: { cls: 'gpu', vramMb: 6144, ramMb: 8192, argv: (args) => args },
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const pidAlive = (pid: number | undefined): pid is number => {
  // (Only a number is an integer.)
  if (!Number.isInteger(pid) || pid! <= 0) return false
  try { process.kill(pid!, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}
/** A process's start time (clock ticks since boot, Linux), so a number reused by another process is not taken for it. (Here and below `pop` has something to give: what is split is at least one piece.) */
const procStart = (pid: number) => { try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ')[19] ?? null } catch { return null } }
const alive = (who: Process | null | undefined): who is Process => !!who && pidAlive(who.pid) && (!who.start || procStart(who.pid) === who.start)
const procOf = (pid: number): Process => ({ pid, start: procStart(pid) })
const me = () => procOf(process.pid)
/** Whether `pid` leads a process group, so that `-pid` is that group and no other. (Never of 1: -1 is every process there is.) */
const leadsGroup = (pid: number) => { if (!Number.isInteger(pid) || pid <= 1) return false; try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ')[2] === String(pid) } catch { return false } }
const commandOf = (pid: number) => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim() } catch { return '' } }
const secs = (ms: number | null | undefined) => (ms === undefined || ms === null || !Number.isFinite(ms) ? '-' : ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 60_000).toFixed(1)} min`)

/** What a JSON file holds, or null without one. `T` is what its reader takes it for: nothing checks it, and the queue's own files are written whole by `writeJson`. */
const readJson = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }
const writeJson = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.new`
  writeFileSync(tmp, JSON.stringify(value))
  renameSync(tmp, file)
}
const ticketFile = (id: string) => join(TICKETS, `${id}.json`)
export const jobDir = (id: string) => join(JOBS_ROOT, id)
const readTicket = (id: string) => readJson<Ticket>(ticketFile(id))
// Only a cooperating, direct CPU child can request another invocation. A wrapper might
// contain other commands with side effects. Never replay it or infer a yield from an exit alone.
const YIELD_SCAN = 76
// A restart reloads imports. Pin staged, unstaged and new source bytes as well as
// the commit. Never write a diff to the queue. If Git is unavailable, run in one piece.
function scanSource() {
  const head = checkoutHead()
  if (!head) return null
  const hash = createHash('sha256').update(head)
  for (const args of [['diff', '--name-only', '--no-renames', '-z', head], ['ls-files', '-z', '--others', '--exclude-standard']]) {
    const files = spawnSync('git', [...args, '--', '*.ts', '*.mjs', '*.js', '*.json', '*.mts', '*.cjs', '*.cts'],
      { cwd: WORKTREE, encoding: 'utf8', timeout: 3000 })
    if (files.status !== 0) return null
    for (const name of files.stdout.split('\0').filter(Boolean)) {
      const file = join(WORKTREE, name)
      hash.update(name).update('\0').update(existsSync(file) ? sha256(file) : 'deleted')
    }
  }
  return hash.digest('hex')
}
/** Direct, restartable node scans only. Pass a stable digest of the inputs. State must round-trip as JSON. */
export function cpuScan<T>(identity: string) {
  const id = process.env.VW_HEAVY_JOB
  if (!id || process.env.VW_HEAVY_SCAN !== id) return null
  const own = readTicket(id)
  if (!own || own.kind !== 'cpu' || own.exclusive || own.exec?.pid !== process.ppid) return null
  const source = scanSource()
  let resume: T | null = null
  if (own.slices?.length) {
    const saved = readJson<{ identity: string; state: T; source: string }>(join(jobDir(id), 'resume.json'))
    if (!saved || saved.identity !== identity || saved.state == null || !source || saved.source !== source) throw Error('CPU scan inputs changed or checkpoint missing. Start a fresh scan.')
    resume = saved.state
  }
  if (!source) return null
  let nextLook = 0
  return {
    resume,
    /** Call between independent records, with the position of the next one and accumulated results. */
    yieldIfNeeded(state: T) {
      const now = Date.now()
      if (now < nextLook) return
      nextLook = now + 1000
      const live = liveTickets({ readOnly: true })
      const full = live.filter(o => o.cls === 'cpu' && o.state === 'running').length >= readConfig().cpuSlots
      const rotate = full && now - (own.started ?? now) >= 60_000
      const waiting = live.find(o => o.state === 'waiting' && o.prio >= own.prio &&
        (o.cls === 'gpu' ? o.alone && gpuTurnFree() : o.exclusive || rotate))
      if (!waiting) return
      writeJson(join(jobDir(id), 'yield.json'), { identity, state, source })
      console.log(`heavy: yielding at a checkpoint for ${jobName(waiting)}`)
      process.exit(YIELD_SCAN)
    },
  }
}
/** Changes a ticket in place (read, change, write whole). Each ticket is written by its own runner and exec only. */
const updateTicket = (id: string, change: Partial<Ticket>) => {
  const t = readTicket(id)
  if (!t) return null
  Object.assign(t, change)
  writeJson(ticketFile(id), t)
  return t
}
export const readConfig = () => {
  const saved = readJson<Partial<Config>>(CONFIG) ?? {}
  const cfg: Config = { ...DEFAULT_CONFIG, ...saved }
  if (cfg.overlap === false && saved.gpuSlots === undefined && saved.cpuSlots === undefined) {
    cfg.gpuSlots = 1
    cfg.cpuSlots = 1
  }
  cfg.gpuSlots = Math.max(1, Number(cfg.gpuSlots) || 1)
  cfg.cpuSlots = Math.max(1, Number(cfg.cpuSlots) || 1)
  cfg.vramHeadroomMb = Math.max(0, Number(cfg.vramHeadroomMb) || 0)
  cfg.ramHeadroomMb = Math.max(0, Number(cfg.ramHeadroomMb) || 0)
  return cfg
}
const normalizeConfig = (cfgOrOverlap: boolean | Partial<Config>): Config => (typeof cfgOrOverlap === 'boolean'
  ? { overlap: cfgOrOverlap, gpuSlots: 1, cpuSlots: 1, vramHeadroomMb: DEFAULT_CONFIG.vramHeadroomMb, ramHeadroomMb: DEFAULT_CONFIG.ramHeadroomMb }
  : { ...DEFAULT_CONFIG, ...cfgOrOverlap })
const isConcurrent = (cfg: Config) => cfg.overlap || cfg.gpuSlots > 1 || cfg.cpuSlots > 1
const order = (a: Ticket, b: Ticket) => (b.prio - a.prio) || (a.submitted - b.submitted) || (a.id < b.id ? -1 : 1)
/** Which jobs exclude each other: everything, or (overlap on) only jobs of the same class. */
const sameLine = (a: Ticket, b: Ticket, overlap: boolean) => !overlap || a.cls === b.cls

let cachedVram: { at: number; value: Vram | null } = { at: 0, value: null }
/** A whole percentage of the card's time, or null: it may be missing or `[N/A]`. */
const utilOf = (raw: string | undefined) => { const u = raw?.trim() ? Number(raw) : NaN; return Number.isFinite(u) && u >= 0 && u <= 100 ? u : null }
/** Live GPU VRAM `{ freeMb, totalMb, usedMb, utilPct }` from nvidia-smi (cached 1.5 s unless `fresh`), or null if unavailable. */
export function probeGpuVram({ fresh = false }: { fresh?: boolean } = {}): Vram | null {
  const said = process.env.VW_HEAVY_VRAM_FREE_MB
  if (said) {
    const freeMb = Number(said)
    const totalMb = Number(process.env.VW_HEAVY_VRAM_TOTAL_MB ?? Math.max(24564, freeMb))
    // (A test's reading is never made up for by the real card.)
    return Number.isFinite(freeMb) && Number.isFinite(totalMb) ? { freeMb, totalMb, usedMb: Math.max(0, totalMb - freeMb), utilPct: utilOf(process.env.VW_HEAVY_GPU_UTIL) } : null
  }
  const now = Date.now()
  if (!fresh && now - cachedVram.at < 1500) return cachedVram.value
  const r = spawnSync('nvidia-smi', ['--query-gpu=memory.free,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 1500 })
  if (r.status !== 0 || !r.stdout) { cachedVram = { at: now, value: null }; return null }
  const fields = r.stdout.trim().split('\n')[0].split(','), first = fields.slice(0, 3).map((s) => Number(s.trim()))
  const value = first.length === 3 && first.every(Number.isFinite) ? { freeMb: first[0], totalMb: first[1], usedMb: first[2], utilPct: utilOf(fields[3]) } : null
  cachedVram = { at: now, value }
  return value
}

/** A process that holds GPU memory, MB, as nvidia-smi has it. One that only draws (a desktop) may not be listed. */
export interface GpuApp { pid: number; vramMb: number }
let cachedApps: { at: number; value: GpuApp[] | null } = { at: 0, value: null }
/** The processes that hold GPU memory (cached 1.5 s unless `fresh`), or null if nvidia-smi does not say. Rows without a number are left out. */
export function readGpuApps({ fresh = false }: { fresh?: boolean } = {}): GpuApp[] | null {
  const said = process.env.VW_HEAVY_GPU_APPS
  if (said) {
    try {
      const rows: unknown = JSON.parse(said)
      if (!Array.isArray(rows)) return null
      return rows.flatMap((row: Partial<GpuApp> | null) => {
        const pid = Number(row?.pid), vramMb = Number(row?.vramMb)
        return Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(vramMb) && vramMb >= 0 ? [{ pid, vramMb: Math.round(vramMb) }] : []
      })
    } catch { return null }
  }
  if (process.env.VW_HEAVY_VRAM_FREE_MB || process.env.VW_HEAVY_VRAM_SEQ) return []
  const now = Date.now()
  if (!fresh && now - cachedApps.at < 1500) return cachedApps.value
  const r = spawnSync('nvidia-smi', ['--query-compute-apps=pid,used_memory', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 1500 })
  const value = r.status !== 0 ? null : (r.stdout ?? '').split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s*,\s*(\d+)\s*$/.exec(line)
    const pid = Number(m?.[1]), vramMb = Number(m?.[2])
    return Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(vramMb) ? [{ pid, vramMb }] : []
  })
  cachedApps = { at: now, value }
  return value
}

/** Main memory a new job could have, MB (the kernel's own MemAvailable), or null where there is no /proc. */
export function probeRam(): Ram | null {
  const said = process.env.VW_HEAVY_RAM_FREE_MB
  if (said) return { freeMb: Number(said) }
  // (Without that line it throws, as without the file.)
  try { return { freeMb: Math.round(Number(/^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))![1]) / 1024) } } catch { return null }
}
const ramFile = (id: string) => join(jobDir(id), 'ram.json')
const ramHeld = (id: string) => readJson<{ nowMb?: number | null }>(ramFile(id))?.nowMb
/** A job's ticket with the most that it or its ram.json has as the peaks: exec writes them to the ticket only as it ends, and may be cut short or come after its runner. Those of a job in slices are then of the slices before. */
const withPeaks = (t: Ticket): Ticket => {
  const seen = readJson<Pick<Ticket, 'peakRamMb' | 'peakRssMb'>>(ramFile(t.id))
  const most = (...all: unknown[]) => { const known = all.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0); return known.length ? Math.max(...known) : undefined }
  return { ...t, peakRamMb: most(t.peakRamMb, seen?.peakRamMb), peakRssMb: most(t.peakRssMb, seen?.peakRssMb) }
}
/** Why a job is cancelled, in one line of at most `max` characters with no control characters or terminal colours, or undefined where nothing is left of it. */
export const sanitizeReason = (raw: unknown, max = 160): string | undefined => {
  if (typeof raw !== 'string') return undefined
  const text = [...raw.replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim()]
  return (text.length > max ? `${text.slice(0, max - 1).join('').trimEnd()}…` : text.join('')) || undefined
}
/** What `cancel --reason` leaves for the job's runner, which alone writes the ticket. */
const cancelFile = (id: string) => join(jobDir(id), 'cancel.json')
const readCancelReason = (id: string) => sanitizeReason(readJson<{ reason?: unknown }>(cancelFile(id))?.reason)
/** Leaves `reason` for job `id`, unless it is being cancelled already: the first one counts, or that none was given. Gives the one that counts. */
const acceptReason = (id: string, reason?: string) => {
  const file = cancelFile(id), tmp = `${file}.${process.pid}.new`
  if (existsSync(file)) return readCancelReason(id)
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, JSON.stringify({ reason }))
    // (A link is made whole and never over another file, where a rename would take its place.)
    linkSync(tmp, file)
  } catch (e) { if (!existsSync(file)) throw e /* else another was first, whatever failed here */ } finally { rmSync(tmp, { force: true }) }
  return readCancelReason(id)
}
/** Takes the ticket of a job that nothing runs any more. Of all who try at once one alone has it (true), and logs the job. */
const claimTicket = (id: string) => {
  try { unlinkSync(ticketFile(id)); return true } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e }
}
/** Removes what a job that has ended leaves for its log line. */
const clearEnded = (id: string) => { for (const file of [cancelFile(id), ramFile(id)]) rmSync(file, { force: true }) }
/** Stops the `flock` that a killed runner left waiting for heavy.lock. Only where its start time shows that the number is still its own. */
const stopOrphanLocker = ({ locker }: Ticket) => {
  if (!locker?.start || !Number.isInteger(locker.pid) || locker.pid <= 1 || !alive(locker)) return
  try { process.kill(leadsGroup(locker.pid) ? -locker.pid : locker.pid, 'SIGTERM') } catch { /* gone */ }
}
/** Logs a job from inside the lock where its runner is gone and cannot. False if the runner lives, or another has taken the ticket. */
const endWithoutRunner = (id: string, code: number | null, how: string, cancelReason?: string) => {
  const t = readTicket(id)
  if (!t || alive(t.runner)) return false
  const ended = withPeaks(t)
  if (!claimTicket(id)) return false
  trimLog(join(jobDir(id), 'out.log'))
  logJob(ended, code, how, cancelReason)
  clearEnded(id)
  return true
}
/** What every running job holds, read once, so that a decision and the numbers given for it are of the same reading. */
const readHeldRam = (live: Ticket[]): HeldRam => new Map(live.filter((o) => o.state === 'running').map((o) => [o.id, ramHeld(o.id)]))
const ramNeed = (t: Ticket) => t.ramMb ?? KINDS[t.kind]?.ramMb ?? 0
/** How long a job nobody has measured (an older heavy.ts runs it) is taken to be still filling its memory. */
const RAM_GRACE_MS = 60_000
/** What a running job is still to take: what it needs less what it was last seen to hold (by `heldRam`, else its file now). */
const ramToCome = (t: Ticket, now: number, heldRam?: HeldRam) => {
  const held = heldRam ? heldRam.get(t.id) : ramHeld(t.id)
  if (held === undefined && t.started && now - t.started > RAM_GRACE_MS) return 0
  return Math.max(0, ramNeed(t) - (held ?? 0))
}
/** Main memory as `ramFor` counts it: what is free, less the headroom and what running jobs are still to take. Null without a reading. */
export function ramBudget(live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, ram: Ram | null, now = Date.now(), heldRam?: HeldRam): RamBudget | null {
  if (!ram) return null
  const headroomMb = normalizeConfig(cfgOrOverlap).ramHeadroomMb
  const reservedToComeMb = live.filter((o) => o.state === 'running').reduce((s, o) => s + ramToCome(o, now, heldRam), 0)
  return { freeMb: ram.freeMb, headroomMb, reservedToComeMb, availableForNewMb: ram.freeMb - headroomMb - reservedToComeMb }
}
/** Where the options that begin at `from` end: past each word that starts with `-`, the word after one of `valued` too, and a `--`; or at one that `stop` matches. */
function pastOptions(argv: readonly string[], from: number, valued: ReadonlySet<string>, stop?: RegExp) {
  let i = from
  for (; i < argv.length && argv[i].startsWith('-') && !stop?.test(argv[i]); i++) {
    if (argv[i] === '--') return i + 1
    if (valued.has(argv[i])) i++
  }
  return i
}
/** Commands that only run another one, with their options whose value is the next word. */
const WRAPPERS = new Map<string, ReadonlySet<string>>([
  ['env', new Set(['-u', '--unset', '-C', '--chdir'])],
  ['timeout', new Set(['-s', '--signal', '-k', '--kill-after'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['nohup', new Set()],
])
/** env's option that holds a command, or the beginning of one, in one word: its value, or none where that is the next word. */
const ENV_SPLIT = /^(?:-[iv0]*S|--split-string(?:=|$))([^]*)$/
/** Options of npm, pnpm and yarn that say which package is meant, each by one name. */
const PACKAGE_OPTIONS = new Map([['--prefix', '--prefix'], ['-C', '--prefix'], ['--dir', '--prefix'], ['--cwd', '--prefix'], ['-w', '--workspace'], ['--workspace', '--workspace'], ['-F', '--filter'], ['--filter', '--filter']])
const PACKAGE_VALUE = new Set(['--loglevel', '--cache', '--registry', '--userconfig'])
const CARGO_VALUE = new Set(['--color', '--manifest-path', '--config', '-C', '-Z'])
const PYTHON_VALUE = new Set(['-W', '-X', '--check-hash-based-pycs'])

/** node's script, or the text it runs in place of one. Its options are read as `nodeScript` reads them, but text is kept: two of them are two jobs. */
function nodeKey(argv: readonly string[]) {
  let test = false
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--') return ['node', argv[i + 1]]
    if (!argv[i].startsWith('-') || argv[i] === '-') return ['node', argv[i]]
    const option = argv[i].replace(/^--[^=]+/, (name) => name.replaceAll('_', '-')), inline = /^(-e|-pe?|--eval|--print|--run)(?:=([^]*))?$/.exec(option)
    if (inline) return ['node', inline[1] === '--run' ? '--run' : inline[1].includes('p') ? '-p' : '-e', inline[2] ?? argv[i + 1]]
    if (option === '--test') test = true
    if (NODE_VALUE.has(option) || option === '--max-old-space-size') i++
  }
  return ['node', test ? '--test' : undefined]
}
/** A package's script, and which package: `npm run check` is another job with another `--prefix`. npm takes its own options after the script too. */
function packageKey(name: string, argv: readonly string[]) {
  const where: string[] = [], words: string[] = []
  const wanted = () => (/^run(?:-script)?$/.test(words[0] ?? '') ? 2 : 1)
  for (let i = 1; i < argv.length && argv[i] !== '--' && (name === 'npm' || words.length < wanted()); i++) {
    if (!argv[i].startsWith('-')) { if (words.length < wanted()) words.push(argv[i]); continue }
    const eq = argv[i].indexOf('='), option = eq < 0 ? argv[i] : argv[i].slice(0, eq), which = name === 'pnpm' && option === '-w' ? undefined : PACKAGE_OPTIONS.get(option) // (pnpm's -w is its root, and has no value)
    const value = eq >= 0 ? argv[i].slice(eq + 1) : which || PACKAGE_VALUE.has(option) ? argv[++i] : undefined
    if (which && value) where.push(which, value)
  }
  return [name, ...where, ...words]
}
/** A shell's script, or its `-c` command: the first word after all its options (`-euo pipefail -c` has both an option's value and a `-c`). */
function shellKey(name: string, argv: readonly string[]) {
  let i = 1, command = false
  for (; i < argv.length && /^[-+]./.test(argv[i]); i++) {
    if (argv[i] === '--') { i++; break }
    if (argv[i].startsWith('--')) { if (argv[i] === '--rcfile' || argv[i] === '--init-file') i++; continue }
    if (argv[i].startsWith('-') && argv[i].includes('c')) command = true
    i += argv[i].match(/[oO]/g)?.length ?? 0
  }
  return [name, command ? '-c' : undefined, argv[i]]
}
function pythonKey(name: string, argv: readonly string[]) {
  for (let i = 1; i < argv.length; i++) {
    const inline = /^-[bBdEhiIOPqsSuvVx]*([cm])([^]*)$/.exec(argv[i])
    if (inline) return [name, `-${inline[1]}`, inline[2] || argv[i + 1]]
    if (argv[i] === '--') return [name, argv[i + 1]]
    if (!argv[i].startsWith('-') || argv[i] === '-') return [name, argv[i]]
    if (PYTHON_VALUE.has(argv[i])) i++
  }
  return [name]
}
/**
 * What tells one piece of work from another under one label (a ticket's number is given to all of its jobs, #3004): the
 * program and its script, subcommand or inline text, without the options of that, so `sf-map.mjs --dist a` and
 * `--dist b` are one. Null where there is no command.
 */
export function ramCommandKey(argv: readonly string[] | null | undefined): string | null {
  // (A log line is taken as it was read: its words may be anything.)
  if (!Array.isArray(argv) || !argv.every((w) => typeof w === 'string')) return null
  let words: readonly string[] = argv
  // (Each turn drops a wrapper or a -S, so it ends.)
  for (let valued; (valued = WRAPPERS.get(basename(words[0] ?? ''))) !== undefined;) {
    const wrapper = basename(words[0])
    let i = pastOptions(words, 1, valued, wrapper === 'env' ? ENV_SPLIT : undefined)
    const split = wrapper === 'env' ? ENV_SPLIT.exec(words[i] ?? '') : null
    if (split) {
      const text = split[1] || (words[i + 1] ?? '')
      // (What env would unquote or expand is kept as it is.)
      if (/["'\\$#]/.test(text)) return `env -S ${text}`
      words = ['env', ...text.split(/\s+/).filter(Boolean), ...words.slice(split[1] ? i + 1 : i + 2)]
      continue
    }
    if (wrapper === 'env') while (words[i]?.includes('=')) i++
    words = words.slice(wrapper === 'timeout' ? i + 1 : i)
  }
  const name = basename(words[0] ?? '')
  if (!name) return null
  let key: (string | undefined)[]
  if (name === 'node') key = nodeKey(words)
  else if (/^(?:npm|pnpm|yarn)$/.test(name)) key = packageKey(name, words)
  else if (name === 'cargo') key = [name, words[pastOptions(words, words[1]?.startsWith('+') ? 2 : 1, CARGO_VALUE)]]
  else if (/^(?:bash|sh|zsh)$/.test(name)) key = shellKey(name, words)
  else if (/^python[\d.]*$/.test(name)) key = pythonKey(name, words)
  else key = [name, words.slice(1).find((w) => !w.startsWith('-'))]
  return key.filter(Boolean).join(' ')
}
/**
 * What the last three measured runs of this command under this kind and label took, MB. Runs of other commands say
 * nothing of it. Lines without a command are asked only where no line has one; without `argv`, all runs of the label count.
 * A command that has no key has no history, and a line of one is passed over.
 */
function recentPeaks(kind: string, label: string, entries: LogEntry[], argv: readonly string[] | null | undefined, goodOnly = false) {
  if (!label) return []
  const runs = eachJob(entries, []).entries.flatMap((e) => e.kind === kind && e.label === label && e.peakRamMb != null && e.peakRamMb > 0
    ? [{ key: ramCommandKey(e.argv), bare: !e.argv?.length, good: e.code === 0 && e.how === 'ok', peakMb: e.peakRamMb }] : [])
  const want = ramCommandKey(argv), keyed = runs.some((r) => r.key !== null)
  const own = !argv?.length ? runs : want === null ? [] : runs.filter((r) => (keyed ? r.key === want : r.bare))
  return own.filter((r) => r.good || !goodOnly).slice(-3).map((r) => r.peakMb)
}
/** The most this command took in its last three measured runs under this label, or null. */
export function ramHistoryMb(kind: string, label: string, entries: LogEntry[], argv?: readonly string[] | null) {
  const seen = recentPeaks(kind, label, entries, argv)
  return seen.length ? Math.max(...seen) : null
}
const ramBefore = (kind: string, label: string, argv: readonly string[]) => (label ? ramHistoryMb(kind, label, readLog(), argv) : null)

/** Appends one finished job to the log, with its times, and why it was cancelled if that was said. */
const logJob = (t: Ticket, code: number | null, how: string, cancelReason?: string) => {
  const ranFrom = t.turnAt ?? t.started, ended = Date.now()
  const slices = t.slices ?? [], first = slices[0] ?? t
  const total = (measure: (s: typeof slices[number]) => number) => slices.reduce((sum, s) => sum + measure(s), 0)
  const ran = total(s => s.ended - s.started) + (ranFrom ? ended - ranFrom : 0)
  const entry = {
    id: t.id, kind: t.kind, cls: t.cls, label: t.label, prio: t.prio, host: t.host ?? LOCAL_HOST, dataRoot: t.dataRoot ?? DATA_ROOT, requires: t.requires ?? null,
    worktree: t.worktree, cwd: t.cwd, argv: t.argv, inputs: t.inputs ?? [], outputs: t.outputs ?? [],
    alone: Boolean(t.alone), exclusive: Boolean(t.exclusive), ramMb: ramNeed(t), ramSource: t.ramSource ?? null, vramMb: t.vramMb ?? null, gitHead: t.gitHead ?? null,
    // Report the whole wait/run totals. The last start and preceding slices give exact occupancy.
    submitted: first.submitted, lockAsked: t.lockAsked ?? null, started: t.started ?? null, turnAt: t.turnAt ?? null, ended,
    ...(slices.length ? { slices } : {}),
    // Waiting in line, then for heavy.lock, then (a GPU job) for its turn: each apart, and the run itself.
    queueWaitMs: t.lockAsked ? total(s => s.lockAsked - s.submitted) + t.lockAsked - t.submitted : null,
    lockWaitMs: t.started && t.lockAsked ? total(s => s.started - s.lockAsked) + t.started - t.lockAsked : null,
    waitMs: ranFrom || slices.length ? ended - first.submitted - ran : null,
    runMs: ranFrom || slices.length ? ran : null,
    positionAtSubmit: t.positionAtSubmit, attempts: t.attempts ?? 0, peakRssMb: t.peakRssMb ?? null, peakRamMb: t.peakRamMb ?? null, code, how,
    // (Those a job has not are not written.)
    outsidePeakMb: t.outsidePeakMb, outsidePeakCount: t.outsidePeakCount, outsideLabels: t.outsideLabels, loadMax: t.loadMax,
    outsideVramPeakMb: t.outsideVramPeakMb, outsideGpuCount: t.outsideGpuCount, outsideGpuLabels: t.outsideGpuLabels,
    cancelReason,
  }
  mkdirSync(HEAVY_HOME, { recursive: true })
  appendFileSync(LOG, `${JSON.stringify(entry)}\n`)
  return entry
}
export const readLog = (): LogEntry[] => {
  let text = ''
  try { text = readFileSync(LOG, 'utf8') } catch { return [] }
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

/**
 * The tickets still live, oldest first. One whose runner and job have both gone is logged as lost and removed; one
 * whose runner has not said itself yet is given 30 s. Stats skips dead tickets without changing the queue.
 */
export function liveTickets({ readOnly = false } = {}) {
  let names: string[] = []
  try { names = readdirSync(TICKETS).filter((n) => n.endsWith('.json')) } catch { return [] }
  const live: Ticket[] = []
  for (const name of names) {
    const t = readJson<Ticket>(join(TICKETS, name))
    if (!t) continue
    const young = !t.runner && Date.now() - t.submitted < 30_000
    if (young || alive(t.runner) || alive(t.exec)) { live.push(t); continue }
    if (readOnly) continue
    const ended = withPeaks(t)
    if (!claimTicket(basename(name, '.json'))) continue
    stopOrphanLocker(t)
    logJob(ended, null, 'lost: its runner and job ended without finishing it')
    clearEnded(t.id)
  }
  return live.sort(order)
}

/**
 * Whether ticket `t` may start now: respects overlap, per-class slot limits (`gpuSlots`, `cpuSlots`), `--exclusive`
 * (no other job of its class), `--alone` (no other job at all; `live` is in the order of the line), GPU turn
 * availability (`gpuFree`), live VRAM headroom (`vram`) with startup reservation grace, and free main memory (`ram`).
 * A GPU job is passed over while every GPU turn is held (`gpuFree` false), so CPU jobs behind it are not held up.
 * The first GPU job when none are running always fits regardless of free VRAM so large models never starve.
 */
export function mayStart(t: Ticket, live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, gpuFree = true, vram: Vram | null = null, now = Date.now(), ram: Ram | null = null, heldRam?: HeldRam) {
  return slotFor(t, live, cfgOrOverlap, gpuFree, vram, now) && ramFor(t, live, cfgOrOverlap, gpuFree, vram, now, ram, heldRam)
}

/**
 * Whether main memory allows it, which both classes share. Those running keep what they are still to take, and those
 * before it in line that can start now go first. One that has waited too long for memory lets nobody past, and the
 * first job with none running always starts.
 */
function ramFor(t: Ticket, live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, gpuFree: boolean, vram: Vram | null, now: number, ram: Ram | null, heldRam?: HeldRam) {
  if (!ram) return true
  const cfg = normalizeConfig(cfgOrOverlap), running = live.filter((o) => o.id !== t.id && o.state === 'running')
  let left = ram.freeMb - cfg.ramHeadroomMb - running.reduce((s, o) => s + ramToCome(o, now, heldRam), 0), first = running.length === 0
  for (const o of live) {
    if (o.id === t.id) return first || left >= ramNeed(t)
    if (o.state === 'running' || !slotFor(o, live, cfgOrOverlap, gpuFree, vram, now)) continue
    if (first || left >= ramNeed(o)) { left -= ramNeed(o); first = false }
    else if (now - o.submitted > VRAM_STARVE_MS) return false
  }
  return false
}

function slotFor(t: Ticket, live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, gpuFree: boolean, vram: Vram | null, now: number) {
  const cfg = normalizeConfig(cfgOrOverlap)
  if (!cfg.overlap) {
    if (live.some((o) => o.id !== t.id && o.state === 'running')) return false
    return live.find((o) => o.state !== 'running' && (o.cls !== 'gpu' || gpuFree))?.id === t.id
  }
  if (live.some((o) => o.id !== t.id && o.state === 'running' && (t.alone || o.alone))) return false
  // Those before it in line start before it, unless they wait for a GPU turn: then they hold nobody up.
  const ahead = live.slice(0, Math.max(0, live.findIndex((o) => o.id === t.id)))
  if (ahead.some((o) => (t.alone || o.alone) && o.state !== 'running' && (o.cls !== 'gpu' || gpuFree))) return false
  const line = live.filter((o) => o.cls === t.cls)
  const maxSlots = t.cls === 'gpu' ? cfg.gpuSlots : cfg.cpuSlots
  const running = line.filter((o) => o.id !== t.id && o.state === 'running')
  if (running.length >= maxSlots) return false
  if (t.exclusive && running.length > 0) return false
  if (running.some((o) => o.exclusive)) return false
  if (t.cls === 'gpu' && !gpuFree) return false

  let slotsLeft = maxSlots - running.length
  const reserved = t.cls === 'gpu' && vram
    ? running.filter((o) => !o.started || now - o.started < VRAM_GRACE_MS).reduce((s, o) => s + (o.vramMb ?? 0), 0)
    : 0
  let availVram = t.cls === 'gpu' && vram ? vram.freeMb - reserved : Infinity
  const waiting = line.filter((o) => o.state !== 'running')

  for (const o of waiting) {
    if (o.id === t.id) {
      if (slotsLeft <= 0) return false
      if (t.cls === 'gpu' && vram && (running.length > 0 || slotsLeft < maxSlots)) {
        return availVram >= (t.vramMb ?? 0) + cfg.vramHeadroomMb
      }
      return true
    }
    if (o.exclusive) return false
    if (t.cls === 'gpu') {
      const oNeeds = o.vramMb ?? 0
      const oFits = !vram || (running.length === 0 && slotsLeft === maxSlots) || availVram >= oNeeds + cfg.vramHeadroomMb
      if (oFits) {
        slotsLeft--
        availVram -= oNeeds
        if (slotsLeft <= 0) return false
      } else if (now - o.submitted > VRAM_STARVE_MS) {
        return false
      }
    } else {
      slotsLeft--
      if (slotsLeft <= 0) return false
    }
  }
  return false
}

const jobName = (t: Pick<Ticket, 'kind' | 'label'>) => `${t.kind}${t.label ? ` ${t.label}` : ''}`
/** The first few of these jobs by name. */
const jobNames = (list: Pick<Ticket, 'kind' | 'label'>[]) => `${list.slice(0, 4).map(jobName).join(', ')}${list.length > 4 ? ` and ${list.length - 4} more` : ''}`

/**
 * What ticket `t`, waiting in `live`, waits for, in words: null exactly when its runner would start it (and for one that
 * runs or is not in the line, which waits for nothing). The decision is `mayStart`'s; `slotWait` and `ramWait` only find
 * which of its rules said no, in the order it has them, from the same reading of what running jobs hold.
 */
export function explainWait(t: Ticket, live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, ctx: WaitContext = {}): string | null {
  const own = live.find((o) => o.id === t.id)
  if (!own || own.state === 'running' || t.state === 'running') return null
  const { gpuFree = true, vram = null, ram = null, legacyWaits = false, now = Date.now(), gpuTurns: held = [], heldRam = readHeldRam(live) } = ctx
  const lane = legacyWaits ? 'a lane on flock' : null
  if (mayStart(t, live, cfgOrOverlap, gpuFree, vram, now, ram, heldRam)) return lane
  const why = slotFor(t, live, cfgOrOverlap, gpuFree, vram, now) ? ramWait(t, live, cfgOrOverlap, gpuFree, vram, now, ram, heldRam) : slotWait(t, live, cfgOrOverlap, gpuFree, vram, now, held)
  return lane ? `${why}; also ${lane}` : why
}

/** Which rule of `slotFor` keeps `t` back (it does). */
function slotWait(t: Ticket, live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, gpuFree: boolean, vram: Vram | null, now: number, held: { pid: number | null; what: string }[]) {
  const cfg = normalizeConfig(cfgOrOverlap)
  const running = live.filter((o) => o.id !== t.id && o.state === 'running')
  const ahead = live.slice(0, Math.max(0, live.findIndex((o) => o.id === t.id))).filter((o) => o.state !== 'running')
  // (Those that wait for a GPU turn hold nobody up.)
  const first = ahead.filter((o) => o.cls !== 'gpu' || gpuFree)
  const turn = `a free GPU turn (held by ${held.map((h) => `pid ${h.pid ?? '?'} ${h.what.slice(0, 80)}`).join('; ') || 'nobody known'})`
  if (!cfg.overlap) {
    if (running.length) return `the running job (${jobNames(running)}; one at a time)`
    return t.cls === 'gpu' && !gpuFree ? turn : `ahead in the queue (${jobNames(first)}; one at a time)`
  }
  const aloneRuns = running.filter((o) => o.alone), aloneAhead = first.filter((o) => o.alone)
  if (aloneRuns.length) return `running [alone] job (${jobNames(aloneRuns)})`
  if (t.alone && running.length) return `running jobs to finish ([alone]): ${jobNames(running)}`
  if (aloneAhead.length) return `an [alone] job ahead (${jobNames(aloneAhead)})`
  if (t.alone && first.length) return `jobs ahead to finish ([alone]): ${jobNames(first)}`

  const mine = running.filter((o) => o.cls === t.cls), maxSlots = t.cls === 'gpu' ? cfg.gpuSlots : cfg.cpuSlots
  const exclusiveRuns = mine.filter((o) => o.exclusive)
  if (exclusiveRuns.length) return `an [exclusive] job (${jobNames(exclusiveRuns)}, running)`
  if (mine.length >= maxSlots) return `${t.cls} slot (${mine.length}/${maxSlots} busy: ${jobNames(mine)})`
  if (t.exclusive && mine.length) return `running ${t.cls} jobs to finish ([exclusive]): ${jobNames(mine)}`
  if (t.cls === 'gpu' && !gpuFree) return turn

  const reserved = mine.filter((o) => !o.started || now - o.started < VRAM_GRACE_MS).reduce((s, o) => s + (o.vramMb ?? 0), 0)
  let availVram = t.cls === 'gpu' && vram ? vram.freeMb - reserved : Infinity
  const starting: Ticket[] = []
  for (const o of ahead.filter((a) => a.cls === t.cls)) {
    if (o.exclusive) return `an [exclusive] job (${jobName(o)}, ahead)`
    if (mine.length + starting.length === 0 || availVram >= (o.vramMb ?? 0) + cfg.vramHeadroomMb) {
      starting.push(o)
      availVram -= o.vramMb ?? 0
      if (mine.length + starting.length >= maxSlots) return `ahead in ${t.cls} queue (${jobNames(starting)})`
    } else if (now - o.submitted > VRAM_STARVE_MS) return `GPU VRAM (queued behind starved waiter ${o.label || o.id})`
  }
  if (Number.isFinite(availVram)) return `GPU VRAM (${availVram} MB free after reserve, needs ${(t.vramMb ?? 0) + cfg.vramHeadroomMb} MB)`
  return 'its place in line'
}

/** Which rule of `ramFor` keeps `t` back (it does, and `slotFor` does not). */
function ramWait(t: Ticket, live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, gpuFree: boolean, vram: Vram | null, now: number, ram: Ram | null, heldRam: HeldRam) {
  const budget = ramBudget(live, cfgOrOverlap, ram, now, heldRam)
  if (!budget) return 'main memory'
  const starting: Ticket[] = []
  let left = budget.availableForNewMb, first = !live.some((o) => o.id !== t.id && o.state === 'running')
  for (const o of live) {
    if (o.id === t.id) break
    if (o.state === 'running' || !slotFor(o, live, cfgOrOverlap, gpuFree, vram, now)) continue
    if (first || left >= ramNeed(o)) { left -= ramNeed(o); first = false; starting.push(o) }
    else if (now - o.submitted > VRAM_STARVE_MS) return `main memory (queued behind starved waiter ${o.label || o.id})`
  }
  const before = starting.length ? ` and ${budget.availableForNewMb - left} MB for ${jobNames(starting)} ahead` : ''
  return `main memory (${left} MB budget after ${budget.reservedToComeMb} MB reserved${before}, needs ${ramNeed(t)} MB)`
}

/**
 * The jobs behind `t` that `t` alone holds back: each could start now if `t`, which waits and cannot start, were not in
 * line. In the order of the line. None for a job that runs, is ready or is not in the line, and none while a lane on
 * flock goes first. `ctx.vram` is the card as the GPU jobs behind see it, so it is wanted for a CPU job `t` too.
 */
export function blockedReadyBehind(t: Ticket, live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, ctx: WaitContext = {}): Ticket[] {
  const at = live.findIndex((o) => o.id === t.id)
  if (at < 0 || t.state === 'running' || live[at].state === 'running' || ctx.legacyWaits) return []
  const { gpuFree = true, vram = null, ram = null, now = Date.now(), heldRam = readHeldRam(live) } = ctx
  const may = (o: Ticket, line: Ticket[]) => mayStart(o, line, cfgOrOverlap, gpuFree, o.cls === 'gpu' ? vram : null, now, ram, heldRam)
  if (may(t, live)) return []
  const without = live.filter((o) => o.id !== t.id)
  return live.slice(at + 1).filter((o) => o.state !== 'running' && !may(o, live) && may(o, without))
}

/** Legacy (`flock`) holders and waiters of heavy.lock other than the queue's own, from /proc/locks. */
export function legacyLock(): { held: LockHolder[]; waiting: LockHolder[] } {
  let ino: number | null = null
  try { ino = statSync(LEGACY_LOCK).ino } catch { return { held: [], waiting: [] } }
  let text = ''
  try { text = readFileSync('/proc/locks', 'utf8') } catch { return { held: [], waiting: [] } }
  const held: LockHolder[] = [], waiting: LockHolder[] = []
  for (const line of text.split('\n')) {
    const m = /^\d+:\s+(->\s+)?FLOCK\s+\S+\s+(READ|WRITE)\s+(\d+)\s+[\da-f]+:[\da-f]+:(\d+)\s/.exec(line)
    if (!m || Number(m[4]) !== ino) continue
    const pid = Number(m[3]), what = commandOf(pid)
    ;(m[1] ? waiting : held).push({ pid, mode: m[2] === 'READ' ? 'shared' : 'exclusive', what, queue: what.includes('heavy.ts _exec') })
  }
  return { held, waiting }
}

/**
 * What a job of class `cls` decides by now, for `mayStart` and `explainWait`: the same to its runner and to who asks
 * after it. The card is asked only for a GPU job, and not when its reading is given (`vram`).
 */
function lookAround(cls: JobClass, live: Ticket[], cfg: Config, vram = cls === 'gpu' ? probeGpuVram() : null) {
  // Read once: whether a turn is free and who holds them are of the same moment.
  const { active: gpuTurns, stale: staleTurns } = readGpuTurns()
  return {
    vram, ram: probeRam(), heldRam: readHeldRam(live),
    // With concurrency on, queue jobs share the lock: one that would join them stands aside for a lane still on flock.
    legacyWaits: isConcurrent(cfg) && live.some((o) => o.state === 'running') && legacyLock().waiting.some((w) => !w.queue),
    gpuFree: gpuTurnFree(gpuTurns), gpuTurns, staleTurns, now: Date.now(),
  }
}

/** The commit checked out where `dir` is, or null outside a git repository. */
function checkoutHead(dir = WORKTREE) {
  try {
    const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', timeout: 500, killSignal: 'SIGKILL' })
    return git.status === 0 ? git.stdout.trim() : null
  } catch { return null }
}

function submit(kind: string, args: string[], { prio = 'normal', label = '', vramMb = null, ramMb = null, exclusive = false, alone = false, cwd = process.cwd(), inputs = [], outputs = [], assetId = null }: SubmitOptions = {}) {
  const k = KINDS[kind]
  if (!k) throw new Error(`unknown kind "${kind}": one of ${Object.keys(KINDS).join(', ')}`)
  if (!(prio in PRIO)) throw new Error(`--prio is high, normal or low, not "${prio}"`)
  const argv = k.argv(args)
  if (!argv.length) throw new Error(`${kind} needs a command after --`)
  pruneJobs()
  const submitted = Date.now()
  const id = `${submitted}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`
  const cfg = readConfig()
  if (vramMb !== null && (!Number.isFinite(Number(vramMb)) || Number(vramMb) < 0)) throw new Error(`--vram must be a non-negative number of MB, not "${vramMb}"`)
  const resolvedVram = vramMb !== null ? Number(vramMb) : (k.vramMb ?? 0)
  if (ramMb !== null && (!Number.isFinite(Number(ramMb)) || Number(ramMb) < 0)) throw new Error(`--ram must be a non-negative number of MB, not "${ramMb}"`)
  const histRam = ramMb === null ? ramBefore(kind, label, argv) : null
  const ticket: Ticket = {
    id, kind, cls: k.cls, prio: PRIO[prio], label, vramMb: resolvedVram, ramMb: ramMb !== null ? Number(ramMb) : histRam ?? k.ramMb, ramSource: ramMb !== null ? 'flag' : histRam !== null ? 'history' : 'default', exclusive: !!(exclusive || alone), alone: !!alone,
    host: LOCAL_HOST, dataRoot: DATA_ROOT, requires: requirements(kind, label, k.cls),
    // (A kind that runs a script of ours runs this checkout's, wherever it runs; a whole command, what is in its folder.)
    worktree: WORKTREE, gitHead: checkoutHead(argv === args ? resolve(cwd) : WORKTREE), cwd: resolve(cwd), argv, ...jobFiles(kind, args, { inputs, outputs, assetId }, cwd), submitted, state: 'waiting', attempts: 0,
  }
  ticket.positionAtSubmit = liveTickets().filter((o) => sameLine(o, ticket, cfg.overlap) && order(o, ticket) < 0).length
  mkdirSync(jobDir(id), { recursive: true })
  writeJson(ticketFile(id), ticket)
  const out = openSync(join(jobDir(id), 'out.log'), 'a')
  const runner = spawn(node, [SELF, '_run', id], { cwd: ticket.cwd, detached: true, stdio: ['ignore', out, out] })
  runner.unref()
  return { id, runnerPid: runner.pid, position: ticket.positionAtSubmit, log: join(jobDir(id), 'out.log') }
}

/** Up to `bytes` of `file` from `at`. */
const readBytes = (file: string, at: number, bytes: number) => {
  const fd = openSync(file, 'r')
  try { const buf = Buffer.alloc(bytes); return buf.subarray(0, readSync(fd, buf, 0, bytes, at)) } finally { closeSync(fd) }
}
const readPart = (file: string, at: number, bytes: number) => readBytes(file, at, bytes).toString('utf8')
const TAIL_LINES = 40, TAIL_BYTES = 64 * 1024
/**
 * The last 40 lines of a job's output, out of its last 64 KB (never the whole file: a bake prints its whole result,
 * about 160 MB), under a line that says so where there was more. A newline at the end does not begin another line.
 */
function endOfLog(file: string) {
  const size = statSync(file).size, bytes = readBytes(file, Math.max(0, size - TAIL_BYTES), TAIL_BYTES)
  let from = 0
  // (The rest of a character that the cut went through: up to three bytes.)
  if (size > TAIL_BYTES) while (from < 3 && (bytes[from] & 0xc0) === 0x80) from++
  const text = bytes.toString('utf8', from)
  const lines = text.split('\n'), atEnd = text.endsWith('\n') ? 1 : 0, count = lines.length - atEnd
  if (size <= TAIL_BYTES && count <= TAIL_LINES) return text
  // (Lines so long that 40 whole ones are not in what was read: the first is cut.)
  const shown = count > TAIL_LINES ? `${TAIL_LINES} lines` : `${TAIL_BYTES / 1024} KB`
  const all = size <= TAIL_BYTES ? `${TAIL_LINES} of ${count} lines` : `${shown} of ${size < 1024 * 1024 ? `${Math.ceil(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`} log`
  return `[heavy: showing last ${all}; full output in ${file} or pass --full to heavy.ts wait (or to heavy.ts <kind>)]\n${lines.slice(-TAIL_LINES - atEnd).join('\n')}`
}
/** What the first write of `print` that failed said. */
let printFailed: Error | null = null
/** Writes to stdout as console.log does, but keeps what goes wrong (a full disk, a reader that has gone), and prints no more after it. */
async function print(part: string | Uint8Array) {
  if (!printFailed) printFailed = await new Promise<Error | null>((done) => { process.stdout.write(part, (e) => { done(e ?? null) }) })
}
const codeOf = (e: unknown) => (e instanceof Error && 'code' in e ? e.code : undefined)
/** Prints a job's whole output, a part at a time. Of one that cannot be read it says so. */
async function printLog(file: string) {
  try {
    for await (const part of createReadStream(file)) { await print(part); if (printFailed) return }
  } catch (e) {
    await print(codeOf(e) === 'ENOENT' ? `[heavy: no output left at ${file}]\n` : `[heavy: could not read ${file}: ${e instanceof Error ? e.message : e}]\n`)
  }
}
const KEEP_LOG = 2 * 1024 * 1024
/** Cuts a finished job's output to its first and last 2 MB, so the job folders stay small. */
export function trimLog(file: string) {
  let size = 0
  try { size = statSync(file).size } catch { return }
  if (size <= 4 * KEEP_LOG) return
  const head = readPart(file, 0, KEEP_LOG), tail = readPart(file, size - KEEP_LOG, KEEP_LOG)
  writeFileSync(file, `${head}\n[heavy: ${size - 2 * KEEP_LOG} bytes of output cut here]\n${tail}`)
}

/** How many `*.log` files of a failed job's temp folder are kept. */
const MAX_KEPT_TMP_LOGS = 20
/**
 * Empties a job's temp folder as the job ends, and gives the names of what it kept, sorted. With `keepLogs` that is the
 * newest `*.log` files directly in it, where the job said they are (a check run prints the path of each failed check's
 * whole output); without one the folder goes too. No link is followed, neither in the folder nor in its place.
 */
export function cleanJobTmp(tmp: string, keepLogs: boolean): string[] {
  const remove = (path: string) => rmSync(path, { recursive: true, force: true })
  const look = (path: string) => { try { return lstatSync(path) } catch { return null } }
  if (!keepLogs || !look(tmp)?.isDirectory()) { remove(tmp); return [] }
  let names: string[]
  try { names = readdirSync(tmp) } catch { return [] }
  const logs: { name: string; at: number }[] = []
  for (const name of names) {
    const st = name.endsWith('.log') ? look(join(tmp, name)) : null
    if (st?.isFile() && st.size > 0) logs.push({ name, at: st.mtimeMs })
    else remove(join(tmp, name))
  }
  logs.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1))
  const kept: string[] = []
  for (const [i, { name }] of logs.entries()) {
    const path = join(tmp, name)
    if (i >= MAX_KEPT_TMP_LOGS) { remove(path); continue }
    // (One too long that cannot be cut, as it may not be read or written, is not kept whole.)
    try { trimLog(path); kept.push(name) } catch { remove(path) }
  }
  if (!kept.length) remove(tmp)
  return kept.sort()
}

/** Removes job folders (their output logs, and the logs a failed job left in its temp folder) older than three days. */
function pruneJobs() {
  let names: string[] = []
  try { names = readdirSync(JOBS_ROOT) } catch { return }
  for (const n of names) {
    const at = Number(n.split('-')[0])
    if (Number.isFinite(at) && Date.now() - at > 3 * 86_400_000 && !existsSync(ticketFile(n))) rmSync(join(JOBS_ROOT, n), { recursive: true, force: true })
  }
}

/**
 * A GPU turn for job `t`, taken by the runner and lent to what it starts (`back.env`), or null if none comes free in a
 * few seconds. Taken before heavy.lock: daemons outside the queue take turns without the lock, and a capture that
 * asked for its turn only once it had the lock lost every free turn to them (#584: one waited over an hour).
 */
async function takeTurn(t: Ticket) {
  for (const k of ['ENGINE_TURN', 'ENGINE_TURN_LEASE_REF', 'ENGINE_QUIET', 'ENGINE_QUIET_REF']) delete process.env[k]
  process.env.ENGINE_TURN_WAIT ??= '5'
  const { turn }: TurnKit = await import(pathToFileURL(join(t.worktree, 'engine', 'test', 'kit.mjs')).href)
  try { return await turn({ mine: false }) } catch { return null }
}

/** The runner: waits its place, runs the job under the lock (a GPU job with its turn already), logs it. */
async function runner(id: string) {
  const t0 = updateTicket(id, { runner: me() })
  if (!t0) process.exit(1)
  let child: ChildProcess | null = null, stopping = false, cancelReason: string | undefined
  const stop = (sig: string) => {
    if (stopping) return
    stopping = true
    // Once: what is said here is what is logged, whoever cancels it again while it ends.
    try { cancelReason = acceptReason(id) } catch { /* no room to write: it is stopped all the same */ }
    console.log(`heavy: ${id} cancelled (${sig})${cancelReason ? `: ${cancelReason}` : ''}`)
    const exec = readTicket(id)?.exec
    if (alive(exec)) { try { process.kill(exec.pid, 'SIGTERM') } catch { /* gone */ } }
    // (One that could not be started has no number: that throws too.)
    else if (child) { try { process.kill(-child.pid!, 'SIGTERM') } catch { /* gone */ } }
    if (!child) { const t = readTicket(id); rmSync(ticketFile(id), { force: true }); if (t) logJob(t, null, `cancelled (${sig}) while waiting`, cancelReason); clearEnded(id); process.exit(130) }
  }
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => stop(sig))
  let said = 0
  for (;;) {
    const t = readTicket(id)
    if (!t) process.exit(130)
    const cfg = readConfig()
    const live = liveTickets()
    const concurrent = isConcurrent(cfg)
    const seen = lookAround(t.cls, live, cfg), { gpuFree, vram, ram, legacyWaits, now, heldRam } = seen
    if (mayStart(t, live, cfg, gpuFree, vram, now, ram, heldRam) && !legacyWaits) {
      updateTicket(id, { state: 'running', attempts: (t.attempts ?? 0) + 1 })
      let lent: Turn | null = null
      if (t.cls === 'gpu') {
        lent = await takeTurn(t)
        if (!lent) { updateTicket(id, { state: 'waiting' }); await sleep(1000); continue }
        updateTicket(id, { turnTaken: Date.now() })
        console.log(`heavy: ${id} (${t.kind}${t.label ? ` ${t.label}` : ''}) has a GPU turn; taking ${LEGACY_LOCK}`)
      } else console.log(`heavy: ${id} (${t.kind}${t.label ? ` ${t.label}` : ''}) taking ${LEGACY_LOCK}`)
      const wait = lent ? ['-w', String(LOCK_WAIT_WITH_TURN), '-E', String(RETRY)] : []
      updateTicket(id, { lockAsked: Date.now() })
      // A job for itself holds the lock for itself: who decided on an older look at the line, or runs a heavy.ts from
      // before `--alone`, still cannot start beside it.
      child = spawn('flock', [...wait, concurrent && !t.alone ? '-s' : '-x', LEGACY_LOCK, node, SELF, '_exec', id], {
        cwd: t.cwd, detached: true, stdio: 'inherit', env: { ...process.env, ...(lent ? { ...lent.env, VW_HEAVY_TURN_LENT: '1' } : {}), VW_HEAVY_JOB: id, VW_HEAVY_CLASS: t.cls },
      })
      // (At once, and the last the runner writes until flock ends: `exec` waits for it before it writes the ticket itself.)
      if (child.pid) updateTicket(id, { locker: procOf(child.pid) })
      // (`child` is let go of only after this.)
      const code = await new Promise<number>((done) => {
        child!.once('error', (e) => { console.log(`heavy: could not start flock: ${e.message}`); done(127) })
        child!.once('exit', (c, sig) => done(c ?? 128 + (sig === 'SIGKILL' ? 9 : 15)))
      })
      child = null
      lent?.()
      updateTicket(id, { locker: null, ...(lent ? { turnTaken: null } : {}) })
      if (code === RETRY && lent && !readTicket(id)?.started) console.log(`heavy: ${id} no heavy.lock in ${LOCK_WAIT_WITH_TURN} s; gave its GPU turn back`)
      if (code === RETRY && !stopping) {
        updateTicket(id, { state: 'waiting', exec: null, started: null })
        await sleep(3000 + Math.random() * 4000)
        continue
      }
      const done = withPeaks(readTicket(id) ?? t)
      const checkpoint = join(jobDir(id), 'yield.json')
      if (!stopping && code === YIELD_SCAN && done.kind === 'cpu' && !done.exclusive && done.started && done.lockAsked && existsSync(checkpoint)) {
        // flock and the old process tree are gone. Leave this ticket behind the waiting work,
        // preserving priority, cancellation and a single final result for callers of wait.
        renameSync(checkpoint, join(jobDir(id), 'resume.json'))
        const ended = Date.now()
        const slice = { submitted: done.submitted, lockAsked: done.lockAsked, started: done.started, ended }
        updateTicket(id, { slices: [...(done.slices ?? []), slice], submitted: ended,
          state: 'waiting', exec: null, jobPid: undefined, lockAsked: undefined, started: null })
        continue
      }
      trimLog(join(jobDir(id), 'out.log'))
      rmSync(ticketFile(id), { force: true })
      const entry = logJob(done, code, stopping ? 'cancelled' : code === 0 ? 'ok' : 'failed', cancelReason)
      // (Also of a job that ended by itself as it was being cancelled.)
      clearEnded(id)
      console.log(`heavy: ${id} ended ${code}: waited ${secs(entry.waitMs)}, ran ${secs(entry.runMs)}`)
      process.exit(code)
    }
    if (Date.now() - said > 60_000) {
      // (Null only for a job cancelled since its ticket was read: the next look ends this.)
      const why = explainWait(t, live, cfg, seen)
      if (why) { said = Date.now(); console.log(`heavy: ${id} waiting for ${why}`) }
    }
    await sleep(500)
  }
}

/** Kills `pid` (and its group, when it leads one) with TERM, then KILL after `graceMs`; never another process. */
async function stopPid(pid: number | undefined, graceMs = 4000) {
  // (A job's state file may name any number: 1 is never its own.)
  if (!pidAlive(pid) || pid <= 1) return
  const leads = leadsGroup(pid)
  const signal = (sig: string) => { try { process.kill(leads ? -pid : pid, sig) } catch { /* gone */ } }
  signal('SIGTERM')
  const until = Date.now() + graceMs
  while (Date.now() < until && pidAlive(pid)) await sleep(100)
  signal('SIGKILL')
}

/**
 * Resident memory (MB) of every process in the process groups `pgids`, from /proc: what a job and the daemon it
 * started hold, sampled while it runs, so the log says how much a bake or capture needs beside another.
 */
export function groupRssMb(pgids: (number | undefined)[]) {
  const want = new Set(pgids.map(String))
  let kb = 0
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue
    try {
      const stat = readFileSync(`/proc/${n}/stat`, 'utf8').split(') ').pop()!.split(' ')
      if (!want.has(stat[2])) continue
      kb += Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${n}/status`, 'utf8'))?.[1] ?? 0)
    } catch { /* gone meanwhile */ }
  }
  return Math.round(kb / 1024)
}

/**
 * Main memory (MB, swapped out or not, shared pages split between who shares them) of these processes and everything
 * under them. By parent and not by group: a browser leads a group of its own, and a run with 8 GB of pages open was
 * logged as 0.6 GB (`peakRssMb`).
 */
export function treeRamMb(roots: (number | undefined)[]) {
  /** The children of each process, all by number as /proc writes it. */
  const under = new Map<string, string[]>()
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n)) continue
    try { const up = readFileSync(`/proc/${n}/stat`, 'utf8').split(') ').pop()!.split(' ')[1]; under.set(up, [...(under.get(up) ?? []), n]) } catch { /* gone meanwhile */ }
  }
  let kb = 0
  const seen = new Set<string>(), next = roots.filter(Boolean).map(String)
  while (next.length) {
    const n = next.pop()!
    if (seen.has(n)) continue
    seen.add(n)
    next.push(...(under.get(n) ?? []))
    try { for (const m of readFileSync(`/proc/${n}/smaps_rollup`, 'utf8').matchAll(/^(?:Pss|SwapPss):\s+(\d+)/gm)) kb += Number(m[1]) } catch { /* gone, or not ours */ }
  }
  return Math.round(kb / 1024)
}

/** Every workbench daemon this job's state file names, started or starting: its process and its page server. */
export function jobDaemons(id: string) {
  const state = join(jobDir(id), 'daemon.json')
  const pids: (number | undefined)[] = []
  const st = readJson<Daemon>(state)
  if (st) pids.push(st.pid, st.serverPid)
  const starting = readJson<Daemon>(`${state}.starting`)
  if (starting) pids.push(starting.pid)
  return [...new Set(pids.filter((p): p is number => Number.isInteger(p) && p! > 0))]
}

/** Inside the lock: a GPU turn for a GPU job, the job itself, and everything it started stopped after. */
async function exec(id: string) {
  // The runner may have been killed while flock waited: its GPU turn is then anyone's, and nobody would end the job.
  let own = readTicket(id)
  // (A runner that names the job to flock also writes `locker`: two writes at once would lose one. An older one does neither.)
  const until = Date.now() + LOCKER_WAIT_MS
  while (own && !own.locker && process.env.VW_HEAVY_JOB === id && alive(own.runner) && Date.now() < until) { await sleep(10); own = readTicket(id) }
  if (!own) process.exit(1)
  if (!alive(own.runner)) {
    console.log(`heavy: ${id} runner is gone; not starting job`)
    endWithoutRunner(id, null, 'lost: its runner ended before the job started')
    process.exit(1)
  }
  const t0 = updateTicket(id, { exec: me(), started: Date.now(), turnAt: null })
  if (!t0) process.exit(1)
  // What the job reads, as it is now (the bake it captures may have finished after it was submitted).
  const t = updateTicket(id, { inputs: (t0.inputs ?? []).map(hashEntry) })
  if (!t) process.exit(1)
  const dir = jobDir(id), tmp = join(dir, 'tmp')
  mkdirSync(tmp, { recursive: true })
  const lent = t.cls === 'gpu' && process.env.VW_HEAVY_TURN_LENT === '1' && !!process.env.ENGINE_TURN_LEASE_REF
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, VW_WORKBENCH_STATE: join(dir, 'daemon.json'), VW_HEAVY_JOB: id, VW_HEAVY_CLASS: t.cls }
  delete env.VW_HEAVY_TURN_LENT
  if (t.kind === 'cpu' && !t.exclusive && basename(t.argv[0]) === 'node') env.VW_HEAVY_SCAN = id
  else delete env.VW_HEAVY_SCAN
  // The runner's turn, lent on to the job; any other turn or every-turn hold from the submitting shell is not this job's.
  for (const k of ['ENGINE_QUIET', 'ENGINE_QUIET_REF', ...(lent ? [] : ['ENGINE_TURN', 'ENGINE_TURN_LEASE_REF'])]) { delete env[k]; delete process.env[k] }
  let back: Turn | null = null
  if (lent) {
    env.VW_WORKBENCH_START_MS ??= '300000'
    updateTicket(id, { turnAt: Date.now() })
  } else if (t.cls === 'gpu') {
    // Briefly: the runner saw a turn free; if another took it meanwhile, the lock goes to the next job.
    process.env.ENGINE_TURN_WAIT ??= '10'
    const { turn }: TurnKit = await import(pathToFileURL(join(t.worktree, 'engine', 'test', 'kit.mjs')).href)
    try { back = await turn({ mine: false }) } catch (e) {
      console.log(`heavy: ${id} no GPU turn yet, giving the lock back: ${e instanceof Error ? e.message.split('\n')[0] : e}`)
      endWithoutRunner(id, null, 'lost: its runner ended before the job started')
      process.exit(RETRY)
    }
    Object.assign(env, back.env)
    env.VW_WORKBENCH_START_MS ??= '300000'
    updateTicket(id, { turnAt: Date.now() })
  }
  const job = spawn(t.argv[0], t.argv.slice(1), { cwd: t.cwd, env, detached: true, stdio: 'inherit' })
  updateTicket(id, { jobPid: job.pid })
  let peakRssMb = t.peakRssMb ?? 0, peakRamMb = t.peakRamMb ?? 0
  const outside = t.alone || t.exclusive ? watchOutside({ ...t, jobPid: job.pid }) : null
  const outsideGpu = t.cls === 'gpu' ? watchOutsideGpu({ ...t, jobPid: job.pid }) : null
  const sampler = setInterval(() => {
    outside?.look()
    try {
      const pids = [job.pid, ...jobDaemons(id)], nowMb = treeRamMb(pids)
      peakRssMb = Math.max(peakRssMb, groupRssMb(pids))
      peakRamMb = Math.max(peakRamMb, nowMb)
      // (The peaks too, for the log of a job whose exec does not get to write them: see `withPeaks`.)
      writeJson(ramFile(id), { nowMb, peakRamMb, peakRssMb })
    } catch { /* no /proc */ }
    // (Last: nvidia-smi can take a second, and ram.json is what other jobs wait by.)
    outsideGpu?.look()
  }, 2000)
  let signalled: string | null = null
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { signalled = sig; try { process.kill(-job.pid! /* without a number it throws */, 'SIGTERM') } catch { /* gone */ } })
  // Once at the start, for a job over before the first tick; after the signals are handled, as it takes a moment.
  outside?.look()
  outsideGpu?.look()
  const code = await new Promise<number>((done) => {
    job.once('error', (e) => { console.log(`heavy: could not start ${t.argv[0]}: ${e.message}`); done(127) })
    job.once('exit', (c, sig) => done(c ?? (sig === 'SIGKILL' ? 137 : sig === 'SIGINT' ? 130 : 143)))
  })
  clearInterval(sampler)
  updateTicket(id, { peakRssMb, peakRamMb, ...outside?.found(), ...outsideGpu?.found(), outputs: (readTicket(id)?.outputs ?? []).map(hashEntry) })
  // Whatever the job left: its own process group, then any daemon its state file names (spawned detached, so in a
  // group of its own), each by its process number.
  await stopPid(job.pid, 2000)
  try { process.kill(-job.pid!, 'SIGKILL') } catch { /* none left */ }
  const left = jobDaemons(id).filter(pidAlive)
  for (const pid of left) await stopPid(pid)
  if (left.length) console.log(`heavy: ${id} stopped ${left.length} process(es) its job left running: ${left.join(', ')}`)
  back?.()
  // (A scan that yielded is not over, and comes back to an empty temp folder.)
  const yielded = !signalled && code === YIELD_SCAN && t.kind === 'cpu' && !t.exclusive && existsSync(join(dir, 'yield.json'))
  cleanJobTmp(tmp, !yielded && (signalled !== null || code !== 0))
  for (const f of ['daemon.json', 'daemon.json.starting', 'ram.json']) rmSync(join(dir, f), { force: true })
  // Its runner logs the job, unless that was killed meanwhile. (Nobody is left to go on with a scan that yielded.)
  const [exit, how] = signalled ? [143, 'cancelled'] : yielded ? [null, 'lost: its runner ended before its scan was over'] : [code, code === 0 ? 'ok' : 'failed']
  if (endWithoutRunner(id, exit, how, signalled ? readCancelReason(id) : undefined)) console.log(`heavy: ${id} ended ${exit ?? code}; its runner was gone, so it was logged without it`)
  process.exit(signalled ? 143 : code)
}

/** Waits for job `id` to end (its exit code) or for `maxMs` (STILL_GOING), saying where it is now and then. Of its output it prints the end, or all of it (`full`). */
async function waitFor(id: string, maxMs = Infinity, full = false) {
  const began = Date.now()
  let said = 0, card: { at: number; vram: Vram | null } | null = null
  /** The card's reading serves again for 5 s: nvidia-smi can take over a second, and `--max` is short. */
  const cardVram = () => {
    if (!card || Date.now() - card.at >= 5000) { const vram = probeGpuVram(); card = { at: Date.now(), vram } }
    return card.vram
  }
  /** What job `t` of `live` waits for, and which ready jobs it holds back, in brackets, or nothing. */
  const reason = (t: Ticket, live: Ticket[], cfg: Config) => {
    if (t.state === 'running') return ''
    // (A CPU job's runner does not look at the card: its reading is only for the GPU jobs behind it, if there are any.)
    const gpuBehind = live.slice(live.findIndex((o) => o.id === t.id) + 1).some((o) => o.cls === 'gpu' && o.state !== 'running')
    const vram = t.cls === 'gpu' || gpuBehind ? cardVram() : null
    const seen = lookAround(t.cls, live, cfg, vram)
    const why = explainWait(t, live, cfg, { ...seen, vram: t.cls === 'gpu' ? vram : null })
    if (!why) return ''
    const blocked = blockedReadyBehind(t, live, cfg, seen)
    return ` (${why}${blocked.length ? `; holding back ready: ${jobNames(blocked)}` : ''})`
  }
  for (;;) {
    const ended = readLog().findLast((e) => e.id === id)
    if (ended) {
      process.stdout.on('error', () => { /* `print` keeps it */ })
      const log = join(jobDir(id), 'out.log')
      let tail = ''
      if (full) await printLog(log)
      else try { tail = endOfLog(log) } catch { /* pruned */ }
      const why = sanitizeReason(ended.cancelReason)
      await print(`${tail}\nheavy: ${id} ${ended.how} (exit ${ended.code}${why ? `; reason: ${why}` : ''}): waited ${secs(ended.waitMs)}, ran ${secs(ended.runMs)}; log ${log}\n`)
      if (ended.cls === 'gpu') {
        // The tickets, then the log again: a job that ends loses its ticket before it is logged, and may do so meanwhile.
        const live = liveTickets({ readOnly: true }), { sameClass, sharedMs } = findJobOverlaps(ended, readLog(), live), extra = sameClass.length - 5
        const peers = sameClass.slice(0, 5).map((p) => `${p.label || p.id} (${secs(p.overlapMs)})`).join(', ')
        if (sameClass.length) await print(`heavy: note: overlapped ${sameClass.length} GPU job(s) (${secs(sharedMs)} shared): ${peers}${extra > 0 ? `, +${extra} more` : ''}${ended.exclusive || ended.alone ? '' : ' (use --exclusive if timing-sensitive)'}\n`)
      }
      const noise = outsideNoiseNote(ended)
      if (noise) await print(`${noise}\n`)
      const gpuNote = outsideGpuNote(ended)
      if (gpuNote) await print(`${gpuNote}\n`)
      // (One that failed may have ended before it took what it needs.)
      const ramNote = ended.how === 'ok' && ended.code === 0 ? ramOverReserveAdvice(ended.ramMb, ended.peakRamMb, ended.ramSource ?? null) : null
      if (ramNote) {
        const { reservedMb, peakMb, unusedMb, suggestedMb } = ramNote, flag = ramNote.ramSource === 'flag', history = ramNote.ramSource === 'history'
        const fix = history ? `${ended.label ? `from recent peaks of --label ${ended.label}; ` : ''}pass --ram ${suggestedMb} or use a distinct --label if the workload changed`
          : flag ? `${ended.label ? 'omit --ram to auto-size or ' : ''}pass --ram ${suggestedMb}`
          : `${ended.label ? `future runs with --label ${ended.label} auto-size from recent peaks, or ` : ''}pass --ram ${suggestedMb}${ended.label ? '' : ' or a --label to auto-size'}`
        await print(`heavy: note: reserved ${reservedMb} MB RAM${flag ? ' (--ram)' : history ? ' (history)' : ''}, peaked at ${peakMb} MB (${unusedMb} MB unused; ${fix})\n`)
      }
      // (A reader that has gone, as in `| head`, had what it wanted.)
      if (printFailed && codeOf(printFailed) !== 'EPIPE') throw new Error(`could not print all of the output of ${id} (exit ${ended.code}): ${printFailed.message}; log ${log}`)
      return ended.code ?? 1
    }
    // A job whose runner and job have both ended with no exit record is logged as lost here (never as done).
    const live = liveTickets(), t = live.find((o) => o.id === id)
    if (!t && !readLog().some((e) => e.id === id)) {
      await sleep(1000)
      if (!readLog().some((e) => e.id === id)) { console.log(`heavy: no job ${id} queued, running or logged`); return 1 }
      continue
    }
    if (Date.now() - began > maxMs) {
      console.log(`heavy: ${id} still ${t?.state ?? 'going'}${t ? reason(t, live, readConfig()) : ''}; wait again: node engine/heavy.ts wait ${id}`)
      return STILL_GOING
    }
    if (t && Date.now() - said > 60_000) {
      said = Date.now()
      const cfg = readConfig()
      const ahead = live.filter((o) => sameLine(o, t, cfg.overlap) && o.id !== t.id && (o.state === 'running' || order(o, t) < 0)).length
      console.log(t.state === 'running' ? `heavy: ${id} running ${secs(Date.now() - (t.turnAt ?? t.started ?? Date.now()))}` : `heavy: ${id} waiting, ${ahead} ahead${reason(t, live, cfg)}`)
    }
    await sleep(1000)
  }
}

/** Clock ticks in a second, as /proc counts a process's start. Asked once, and only where there is a /proc to read. */
let clockTicks: number | null = null
const ticksPerSecond = () => {
  clockTicks ??= Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 2000 }).stdout) || 100
  return clockTicks
}
/** When a process started, ms since 1970, or null where that cannot be read. In whole seconds, as the `ps -o lstart=` that kit.mjs asks has it. */
function startedAtMs(pid: number): number | null {
  const ticks = procStart(pid)
  // (Empty or negative, it would still give a time near the boot, before any turn.)
  if (!ticks || !/^\d+$/.test(ticks)) return null
  let boot = NaN
  try { boot = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1]) } catch { /* not Linux */ }
  const at = Math.floor(boot + Number(ticks) / ticksPerSecond()) * 1000
  return Number.isFinite(at) && at > 0 ? at : null
}
/** A number as JSON gave it, or NaN, of which no comparison is true. Never converted: an object in its place could throw. */
const asNumber = (given: unknown) => (typeof given === 'number' ? given : NaN)
const finiteOr = (given: unknown, otherwise = NaN) => (Number.isFinite(asNumber(given)) ? asNumber(given) : otherwise)
/** For a record: what is no number there is null. */
const orNull = (n: number) => (Number.isFinite(n) ? n : null)
/** How long a turn's folder may be there before its holder says who it is (as kit.mjs has it). */
const UNCLAIMED_MS = 10_000

/**
 * Which GPU turns are held, and which are only left on disk, by the rules kit.mjs takes one back by (`expiryOf` there:
 * keep the two alike, also in what they make of a limit of 0 or NaN). Changes nothing: the processes are asked through
 * `probe`. A holder is named by its command only while it holds the turn and is known to be who took it: else the
 * number may be a stranger's by now, and its own lease names it.
 */
export function classifyGpuTurns(entries: GpuTurnEntry[], now = Date.now(), probe: {
  isAlive?: (pid: number) => boolean; startedAt?: (pid: number) => number | null; command?: (pid: number) => string
} = {}): { active: GpuTurn[]; stale: StaleGpuTurn[] } {
  const { isAlive = pidAlive, startedAt = startedAtMs, command = commandOf } = probe
  const defaultLeaseMs = Number(process.env.ENGINE_TURN_LEASE ?? 120) * 1000, defaultMaxMs = Number(process.env.ENGINE_TURN_MAX ?? 3600) * 1000
  const active: GpuTurn[] = [], stale: StaleGpuTurn[] = []
  for (const { turn, pid, pidMtimeMs, dirMtimeMs, lease } of [...entries].sort((a, b) => Number(a.turn) - Number(b.turn))) {
    const noted = (l: Lease | null) => (typeof l?.what === 'string' && l.what) || '?'
    if (pid === null || !Number.isInteger(pid) || pid <= 0) {
      const made = finiteOr(dirMtimeMs), held = { turn, pid: null, since: orNull(made), what: noted(lease) }
      if (now - made > UNCLAIMED_MS) stale.push({ ...held, renewed: null, leaseMs: null, maxMs: null, reason: 'abandoned' })
      else active.push(held)
      continue
    }
    // The start is the lease's whoever wrote it. Its heartbeat and lengths count only if it is of this very process.
    const since = finiteOr(lease?.since, finiteOr(pidMtimeMs)), own = lease?.pid === pid ? lease : null
    const renewed = own ? finiteOr(own.renewed, since) : NaN
    const leaseMs = own ? (asNumber(own.leaseMs) > 0 ? own.leaseMs : defaultLeaseMs) : NaN
    const maxMs = own?.maxMs !== undefined && asNumber(own.maxMs) > 0 ? own.maxMs : defaultMaxMs
    const alive = isAlive(pid), started = alive ? startedAt(pid) : null
    const reason: StaleGpuTurnReason | null = !alive ? 'dead'
      : started !== null && started > since + 1000 ? 'pid-reused'
        : now - renewed > leaseMs ? 'expired'
          : now - since > maxMs ? 'max-hold' : null
    if (reason) stale.push({ turn, pid, since: orNull(since), what: noted(own), renewed: orNull(renewed), leaseMs: orNull(leaseMs), maxMs: orNull(maxMs), reason })
    else active.push({ turn, pid, since: orNull(since), what: (started !== null && Number.isFinite(since) && command(pid)) || noted(own) })
  }
  return { active, stale }
}

/** The machine's GPU turns (engine/test/kit.mjs places) as they are on disk. Only reads: taking a stale one back is kit.mjs's, which does it in one step. */
export function readGpuTurns(dir = TURNS_DIR, now = Date.now()) {
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return classifyGpuTurns([], now) }
  const mtime = (path: string) => { try { return statSync(path).mtimeMs } catch { return null } }
  return classifyGpuTurns(names.filter((n) => /^\d+$/.test(n)).flatMap((turn) => {
    const place = join(dir, turn)
    // The pid before the lease: kit.mjs writes them the other way round, so who sees the pid sees its lease.
    let pid: number | null = null
    try { pid = Number(readFileSync(join(place, 'pid'), 'utf8')) } catch { /* not said yet */ }
    const entry = { turn, pid, pidMtimeMs: mtime(join(place, 'pid')), lease: readJson<Lease>(join(place, 'lease')), dirMtimeMs: mtime(place) }
    // (Without a folder by now, it was given back as it was read.)
    return entry.dirMtimeMs === null ? [] : [entry]
  }), now)
}

/** Whether a GPU turn is free, or can be taken back from who no longer holds it. */
export function gpuTurnFree(held: GpuTurn[] = readGpuTurns().active) {
  return held.length < Number(process.env.ENGINE_TURNS ?? 4)
}

/** A lookback in milliseconds, or null for the entire queue history. */
export function parseDurationMs(raw: string): number | null {
  if (raw === 'all') return null
  const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }
  const match = /^(\d+(?:\.\d+)?|\.\d+)([smhd])$/.exec(raw)
  const ms = match && Number(match[1]) * units[match[2]]
  if (!ms || !Number.isFinite(ms) || ms > 8.64e15) throw new Error('--since expects a positive duration in s/m/h/d (e.g. 30m, 2.5h) or all')
  return ms
}

/**
 * A point in time, ms since 1970: `now`, a time before it (`-10m`), epoch ms, or an ISO-8601 date and time with its
 * timezone. One without a timezone is refused, as is a number too small for ms: a guess would move the window unseen.
 */
export function parseTimeMs(raw: string, now = Date.now()): number {
  const refuse = () => new Error(`"${raw}" is not a time: use ISO-8601 with timezone (2026-12-31T18:00:00Z), epoch ms, -<duration> (-10m, -90s, -1h) or now`)
  if (raw === 'now') return now
  if (raw.startsWith('-')) {
    let ago: number | null = null
    try { ago = parseDurationMs(raw.slice(1)) } catch { /* said below, as its own message is about --since */ }
    if (ago === null) throw refuse()
    return now - ago
  }
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const ms = Number(raw)
    // (1e11 ms is in 1973, 1e11 s in the year 5138. 8.64e15 is the last time a Date can have.)
    if (ms < 1e11 || ms > 8.64e15) throw refuse()
    return ms
  }
  const iso = /^(\d{4}-\d\d-\d\d)(T\d\d:\d\d(?::\d\d(?:\.\d+)?)?)(?:[Zz]|([+-]\d\d):?(\d\d))$/.exec(raw)
  if (!iso) throw refuse()
  const [, date, time, hours, minutes] = iso
  const ms = Date.parse(`${date}${time}${hours ? `${hours}:${minutes}` : 'Z'}`), day = Date.parse(`${date}T00:00:00Z`)
  // (Date.parse takes February 30 for March 2.)
  if (!Number.isFinite(ms) || !Number.isFinite(day) || !new Date(day).toISOString().startsWith(date)) throw refuse()
  return ms
}

const validMs = (ms: number | null): ms is number => ms !== null && Number.isFinite(ms) && ms >= 0

/** Median averages the middle pair. p90 is the nearest rank (90% of samples at or below it). */
function timings(samples: (number | null)[]) {
  const sorted = samples.filter(validMs).sort((a, b) => a - b)
  const count = sorted.length, mid = Math.floor(count / 2)
  const median = count === 0 ? null : count % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return { count, median, p90: sorted[Math.ceil(count * 0.9) - 1] ?? null, max: sorted.at(-1) ?? null }
}

/** A time a job ran, ms since 1970. */
type Span = [from: number, to: number]
/** When a job ran: each completed slice, then its last run, up to `now` while it goes on. */
function runSpans(job: LogEntry | Ticket, now: number) {
  const spans = (job.slices ?? []).map((s): Span => [s.started, s.ended]), ranFrom = job.turnAt ?? job.started
  if (ranFrom != null && !('state' in job && job.state === 'waiting')) spans.push([ranFrom, 'ended' in job ? job.ended : now])
  return spans.filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && to > from)
}
/** The times that are in both. */
function commonSpans(a: Span[], b: Span[]) {
  const both: Span[] = []
  for (const [aFrom, aTo] of a) for (const [bFrom, bTo] of b) {
    const from = Math.max(aFrom, bFrom), to = Math.min(aTo, bTo)
    if (from < to) both.push([from, to])
  }
  return both
}
/** The wall time under any of these: what several cover at once counts once. */
function unionMs(spans: Span[]) {
  let ms = 0, end = -Infinity
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) if (to > end) { ms += to - Math.max(from, end); end = to }
  return ms
}
/** What tells jobs apart: the id, or the record itself where it has none. */
const jobKey = (job: LogEntry | Ticket) => job.id ?? job
/** Each job once: its latest log line (several processes can find the same job lost), and a ticket only of one not logged. */
function eachJob(entries: LogEntry[], live: Ticket[]) {
  const logged = new Map(entries.map((e) => [jobKey(e), e]))
  return { entries: [...logged.values()], live: live.filter((t) => !logged.has(jobKey(t))) }
}
/** What to say of a job that took far less main memory than it reserved, or null: 2 GB or more unused, and half as much again as its peak. Advice only: no rule of the queue reads it. */
export function ramOverReserveAdvice(reservedMb: number | null | undefined, peakMb: number | null | undefined, ramSource: RamSource | null = null) {
  const positive = (mb: number | null | undefined): mb is number => typeof mb === 'number' && Number.isFinite(mb) && mb > 0
  if (!positive(reservedMb) || !positive(peakMb) || reservedMb - peakMb < 2048 || reservedMb < peakMb * 1.5) return null
  return { reservedMb, peakMb, unusedMb: reservedMb - peakMb, suggestedMb: Math.ceil((peakMb * 1.2) / 100) * 100, ramSource }
}
/** The same of a `--ram` as it is submitted, by the most that the last three good runs of its command (`argv`, if given), kind and label took. */
export function submitRamAdvice(kind: string, label: string, explicitRamMb: number | null | undefined, entries: LogEntry[], argv?: readonly string[] | null) {
  if (!label || !Number.isFinite(explicitRamMb) || (explicitRamMb ?? 0) <= 0) return null
  const last3 = recentPeaks(kind, label, entries, argv, true)
  const recentPeakMb = Math.max(...last3), advice = ramOverReserveAdvice(explicitRamMb, recentPeakMb, 'flag')
  return advice && { ...advice, recentPeakMb, samples: last3.length }
}
/** The jobs that ran beside another of these, by `jobKey`. One pass over their starts and ends: the whole history is thousands of jobs. */
function sharedJobs(jobs: (LogEntry | Ticket)[], now: number) {
  type Key = ReturnType<typeof jobKey>
  const events = jobs.flatMap((job) => runSpans(job, now).flatMap(([from, to]) => [{ at: from, delta: 1, key: jobKey(job) }, { at: to, delta: -1, key: jobKey(job) }]))
  const shared = new Set<Key>(), active = new Map<Key, number>()
  // Ends go before starts at the same time: jobs that only touch do not share.
  for (const { delta, key } of events.sort((a, b) => a.at - b.at || a.delta - b.delta)) {
    const runs = (active.get(key) ?? 0) + delta
    if (runs) active.set(key, runs)
    else active.delete(key)
    if (delta < 0 || active.size < 2) continue
    shared.add(key)
    // (Of three or more, those before it are in already.)
    if (active.size === 2) for (const other of active.keys()) shared.add(other)
  }
  return shared
}

/** Which jobs ran at the same time as `target`, longest first, and for how much of its run any other of its class did (`sharedMs`). */
export function findJobOverlaps(target: LogEntry | Ticket, entries: LogEntry[], live: Ticket[] = [], now = Date.now()) {
  const facts = (job: LogEntry | Ticket) => ({
    id: job.id, cls: job.cls, kind: job.kind, label: job.label, state: 'state' in job ? job.state : 'completed',
    alone: Boolean(job.alone), exclusive: Boolean(job.exclusive),
  })
  const ran = runSpans(target, now), shared: Span[] = [], jobs = eachJob(entries, live)
  const peers = [...jobs.entries, ...jobs.live].filter((o) => jobKey(o) !== jobKey(target)).flatMap((o) => {
    const both = commonSpans(ran, runSpans(o, now))
    if (o.cls === target.cls) shared.push(...both)
    return both.length ? [{ ...facts(o), overlapMs: unionMs(both) }] : []
  }).sort((a, b) => b.overlapMs - a.overlapMs || (a.id < b.id ? -1 : 1))
  return { ...facts(target), sharedMs: unionMs(shared), sameClass: peers.filter((p) => p.cls === target.cls), otherClass: peers.filter((p) => p.cls !== target.cls) }
}

/**
 * Which jobs ran between two times (ms since 1970), longest first, and when within them. The busy and shared times are
 * of every job there, also those that `cls` keeps out of `jobs`. `gpuSharedMs`: two or more GPU jobs ran at once.
 */
export function findWindowOverlaps(fromMs: number, toMs: number, entries: LogEntry[], live: Ticket[] = [], { cls, now = Date.now() }: { cls?: JobClass; now?: number } = {}) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) throw new Error(`a window must end after it starts (from ${fromMs} to ${toMs})`)
  const window: Span[] = [[fromMs, toMs]], unique = eachJob(entries, live)
  const jobs = [...unique.entries, ...unique.live].flatMap((job) => {
    // Slices that overlap become one span, so that a job never shares the card with itself.
    const spans: Span[] = []
    for (const [from, to] of commonSpans(runSpans(job, now), window).sort((a, b) => a[0] - b[0])) {
      const last = spans.at(-1)
      if (last && from < last[1]) last[1] = Math.max(last[1], to)
      else spans.push([from, to])
    }
    return spans.length ? [{
      id: job.id, cls: job.cls, kind: job.kind, label: job.label, state: 'state' in job ? job.state : 'completed',
      alone: Boolean(job.alone), exclusive: Boolean(job.exclusive), overlapMs: unionMs(spans), spans,
    }] : []
  }).sort((a, b) => b.overlapMs - a.overlapMs || (a.id < b.id ? -1 : 1))
  const spansOf = (of: JobClass) => jobs.filter((j) => j.cls === of).flatMap((j) => j.spans)
  const gpu = spansOf('gpu')
  let gpuSharedMs = 0, running = 0, previous = fromMs
  for (const { at, delta } of gpu.flatMap(([from, to]) => [{ at: from, delta: 1 }, { at: to, delta: -1 }]).sort((a, b) => a.at - b.at)) {
    if (running >= 2) gpuSharedMs += at - previous
    running += delta
    previous = at
  }
  return {
    from: fromMs, to: toMs, durationMs: toMs - fromMs, cls: cls ?? null,
    gpuBusyMs: unionMs(gpu), gpuSharedMs, cpuBusyMs: unionMs(spansOf('cpu')), jobs: cls ? jobs.filter((j) => j.cls === cls) : jobs,
  }
}

/** Count wall time between changes in queue occupancy. Busy means a queued job ran, regardless of hardware load. */
function gpuTimeline(entries: LogEntry[], live: Ticket[], start: number, now: number) {
  const counts = { gpuRunning: 0, gpuWaiting: 0, cpuRunning: 0, aloneWaiting: 0 }
  type Counter = keyof typeof counts
  const events: { at: number; key: Counter; delta: number }[] = []
  const interval = (key: Counter, from: number, to: number) => {
    const a = Math.max(start, from), b = Math.min(now, to)
    if (a < b) events.push({ at: a, key, delta: 1 }, { at: b, key, delta: -1 })
  }
  const add = (job: LogEntry | Ticket, end: number) => {
    const { submitted, cls } = job
    if (cls === 'cpu') for (const slice of job.slices ?? []) interval('cpuRunning', slice.started, slice.ended)
    if (!Number.isFinite(submitted) || !Number.isFinite(end) || end <= start || submitted >= now || submitted >= end) return
    const ranFrom = 'state' in job && job.state === 'waiting' ? now : job.turnAt ?? job.started ?? end
    if (!Number.isFinite(ranFrom) || ranFrom < submitted || ranFrom > end) return
    if (cls === 'gpu') interval('gpuWaiting', submitted, ranFrom)
    if (job.alone === true) interval('aloneWaiting', submitted, ranFrom)
    interval(cls === 'gpu' ? 'gpuRunning' : 'cpuRunning', ranFrom, end)
  }
  for (const e of entries) add(e, e.ended)
  for (const t of live) add(t, now)

  let gpuBusyMs = 0, gpuSharedMs = 0, gpuWaitingMs = 0, gpuIdleWhileWaitingMs = 0, gpuIdleWhileCpuBusyMs = 0, gpuIdleWhileAloneWaitingMs = 0
  let previous = start, gap = 0, longestGpuIdleGapMs = 0
  for (const { at, key, delta } of events.sort((a, b) => a.at - b.at)) {
    const dt = at - previous
    // Simultaneous starts and ends cannot interrupt a contiguous gap.
    if (dt > 0) {
      if (counts.gpuRunning) gpuBusyMs += dt
      if (counts.gpuRunning >= 2) gpuSharedMs += dt
      if (counts.gpuWaiting) gpuWaitingMs += dt
      if (counts.gpuWaiting && !counts.gpuRunning) {
        gpuIdleWhileWaitingMs += dt
        if (counts.cpuRunning) gpuIdleWhileCpuBusyMs += dt
        if (counts.aloneWaiting) gpuIdleWhileAloneWaitingMs += dt
        gap += dt
        longestGpuIdleGapMs = Math.max(longestGpuIdleGapMs, gap)
      } else gap = 0
    }
    counts[key] += delta
    previous = at
  }
  return { gpuBusyMs, gpuSharedMs, gpuWaitingMs, gpuIdleWhileWaitingMs, gpuIdleWhileCpuBusyMs, gpuIdleWhileAloneWaitingMs, longestGpuIdleGapMs }
}

/** Completion time selects whole-job samples. Only the occupancy timeline clips jobs to the window. */
export function summarizeQueueStats(logged: LogEntry[], tickets: Ticket[], { now = Date.now(), sinceMs = null }: { now?: number; sinceMs?: number | null } = {}) {
  // A job logged twice, or logged since its ticket was read, is one job and does not run beside itself.
  const { entries, live } = eachJob(logged, tickets)
  let windowStart = now
  if (sinceMs != null) windowStart -= sinceMs
  else for (const job of [...entries, ...live]) if (Number.isFinite(job.submitted)) windowStart = Math.min(windowStart, job.slices?.[0]?.submitted ?? job.submitted)

  const done = entries.filter(e => e.ended >= windowStart && e.ended <= now)
  const byClass = (cls: JobClass) => {
    const jobs = done.filter(e => e.cls === cls), current = live.filter(t => t.cls === cls)
    const waiting = current.filter(t => t.state === 'waiting')
    return {
      completed: jobs.length, failed: jobs.filter(e => e.code !== 0).length,
      aloneCount: jobs.filter(e => e.alone === true).length, exclusiveCount: jobs.filter(e => e.exclusive === true).length,
      runningNow: current.length - waiting.length, waitingNow: waiting.length,
      longestWaitingNowMs: waiting.reduce((max, t) => Math.max(max, now - t.submitted), 0),
      waitMs: timings(jobs.map(e => e.waitMs)), runMs: timings(jobs.map(e => e.runMs)),
    }
  }

  // As `findJobOverlaps` has it, against every job and not only those of the window.
  const shared = sharedJobs([...entries, ...live].filter(o => o.cls === 'gpu'), now)
  const sharedCount = done.filter(e => shared.has(jobKey(e))).length

  const measured = done.flatMap(({ id, cls, label, ramMb, peakRamMb, ramSource }) =>
    ramMb != null && ramMb > 0 && peakRamMb != null && peakRamMb > 0
      ? [{ id, cls, label, ramMb, peakRamMb, overReservedMb: ramMb - peakRamMb, ramSource: ramSource ?? null }] : [])
  const overReserved = (jobs: typeof measured) => jobs.reduce((sum, e) => sum + Math.max(0, e.overReservedMb), 0)
  const ram = {
    measuredCount: measured.length,
    totalReservedMb: measured.reduce((sum, e) => sum + e.ramMb, 0),
    totalPeakMb: measured.reduce((sum, e) => sum + e.peakRamMb, 0),
    overReservedTotalMb: overReserved(measured),
    explicitFlagOverReservedMb: overReserved(measured.filter(e => e.ramSource === 'flag')),
    missingRamSource: measured.filter(e => e.ramSource == null).length,
    topOverReserved: measured.filter(e => e.overReservedMb > 0).sort((a, b) => b.overReservedMb - a.overReservedMb).slice(0, 5),
  }

  const rows = [...done, ...live].map(job => {
    const { id, cls, label, alone, exclusive } = job
    const state = 'state' in job ? job.state : 'completed'
    const waitMs = 'waitMs' in job ? job.waitMs : state === 'waiting' ? now - job.submitted : null
    // With the slices before this one, as the log will have it. Not known where the clock puts its start after now.
    const ranFrom = job.turnAt ?? job.started, begun = state === 'running' && ranFrom != null && Number.isFinite(ranFrom) && ranFrom <= now
    const runMs = 'runMs' in job ? job.runMs : begun ? unionMs(runSpans(job, now)) : null
    return { id, cls, label, state, alone: !!alone, exclusive: !!exclusive, waitMs, runMs, peakRamMb: job.peakRamMb ?? null, ramMb: job.ramMb ?? null }
  })
  const top = (key: 'waitMs' | 'runMs') => rows.filter(e => validMs(e[key])).sort((a, b) => Number(b[key]) - Number(a[key])).slice(0, 5)
  return {
    windowStart, now, gpu: { ...byClass('gpu'), sharedCount }, cpu: byClass('cpu'), timeline: gpuTimeline(entries, live, windowStart, now), ram,
    missingSchedulingFlags: done.filter(e => e.alone == null || e.exclusive == null).length,
    longestWaits: top('waitMs').map(({ peakRamMb, ramMb, ...row }) => row),
    longestRuns: top('runMs').map(({ waitMs, ...row }) => row),
  }
}

function formatStats(report: ReturnType<typeof summarizeQueueStats>) {
  const { windowStart, now, timeline: t, ram } = report
  const out = [`Heavy queue  ${new Date(windowStart).toISOString()} – ${new Date(now).toISOString()}`]
  const times = (s: ReturnType<typeof timings>) => [s.median, s.p90, s.max].map(ms => ms != null && ms < 1000 ? `${ms} ms` : secs(ms)).join(' / ')
  for (const cls of ['gpu', 'cpu'] as const) {
    const s = report[cls]
    out.push(`${cls.toUpperCase()}  ${s.completed} completed (${s.failed} failed, ${s.aloneCount} alone, ${s.exclusiveCount} exclusive)  ${s.runningNow} running, ${s.waitingNow} waiting${s.waitingNow ? ` (longest ${secs(s.longestWaitingNowMs)})` : ''}`,
      `     median / p90 / max   wait ${times(s.waitMs)}   run ${times(s.runMs)}`)
  }
  out.push(`GPU queue  busy ${secs(t.gpuBusyMs)}   waiting ${secs(t.gpuWaitingMs)}   idle while waiting ${secs(t.gpuIdleWhileWaitingMs)}`,
    `     of that idle time  CPU busy ${secs(t.gpuIdleWhileCpuBusyMs)}   [alone] waiting ${secs(t.gpuIdleWhileAloneWaitingMs)}   longest gap ${secs(t.longestGpuIdleGapMs)}`)
  if (report.gpu.completed > 0 || t.gpuSharedMs > 0) out.push(`     shared ${secs(t.gpuSharedMs)}${report.gpu.completed ? ` (${report.gpu.sharedCount}/${report.gpu.completed} GPU jobs)` : ''}`)
  if (report.missingSchedulingFlags) out.push(`     ${report.missingSchedulingFlags} older records lack scheduling flags. [alone] and [exclusive] figures may be low.`)
  if (report.longestWaits.length) out.push('Longest waits')
  for (const e of report.longestWaits) out.push(`  ${secs(e.waitMs).padStart(9)}  ${e.cls} ${e.label || e.id}${e.alone ? ' [alone]' : e.exclusive ? ' [exclusive]' : ''}  (${e.state})`)
  if (report.longestRuns.length) out.push('Longest runs')
  for (const e of report.longestRuns) out.push(`  ${secs(e.runMs).padStart(9)}  ${e.cls} ${e.label || e.id}${e.alone ? ' [alone]' : e.exclusive ? ' [exclusive]' : ''}  (${e.state}${e.peakRamMb != null && e.peakRamMb > 0 ? `, ${e.peakRamMb} MB peak` : ''})`)
  if (ram.measuredCount) out.push(`RAM across ${ram.measuredCount} measured jobs  ${ram.totalReservedMb} MB reserved, ${ram.totalPeakMb} MB summed peaks${ram.explicitFlagOverReservedMb > 0 ? ` (${ram.explicitFlagOverReservedMb} MB over-reserved via --ram)` : ''}`)
  if (ram.topOverReserved.length) out.push('Most over-reserved RAM')
  for (const e of ram.topOverReserved) out.push(`  ${e.overReservedMb} MB  ${e.cls} ${e.label || e.id}  (${e.ramMb} MB reserved, ${e.peakRamMb} MB peak)${e.ramSource === 'flag' ? ' [--ram]' : e.ramSource === 'history' ? ' [history]' : e.ramSource === 'default' ? ' [default]' : ''}`)
  return out.join('\n')
}

function stats(args: string[]) {
  let sinceMs = parseDurationMs('1h'), json = false
  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      if (arg === '--json') json = true
      else if (arg === '--since') sinceMs = parseDurationMs(args[++i] ?? '')
      else if (arg.startsWith('--since=')) sinceMs = parseDurationMs(arg.slice('--since='.length))
      else throw new Error(`unexpected argument "${arg}"`)
    }
  } catch (err) {
    console.error(`heavy stats: ${err instanceof Error ? err.message : err}`)
    return 2
  }
  // A job may finish between reads. Prefer its final record to its live ticket.
  const live = liveTickets({ readOnly: true }), entries = readLog()
  const report = summarizeQueueStats(entries, live, { sinceMs })
  console.log(json ? JSON.stringify(report, null, 2) : formatStats(report))
  return 0
}

const WINDOW_USAGE = 'node engine/heavy.ts overlap --from <time> [--to <time>] [--class gpu|cpu] [--json]'

/** What ran in a window of wall-clock time. Reads the queue and changes nothing in it. */
function overlapWindow(args: string[]) {
  const now = Date.now(), given = new Map<string, string>()
  let from: number, to: number, cls: JobClass | undefined
  try {
    for (let i = 0; i < args.length; i++) {
      const [name, inline] = args[i].split(/=(.*)/s), takesValue = ['--from', '--to', '--class'].includes(name)
      if (!takesValue && args[i] !== '--json') throw new Error(args[i].startsWith('-') ? `unexpected argument "${args[i]}"` : `a job (${args[i]}) or a window, not both`)
      if (given.has(name)) throw new Error(`${name} given twice`)
      // (A time may start with one dash: -10m.)
      const value = takesValue ? inline ?? args[++i] : ''
      if (takesValue && (!value || value.startsWith('--'))) throw new Error(`${name} needs a value`)
      given.set(name, value)
    }
    const time = (name: string, raw: string) => { try { return parseTimeMs(raw, now) } catch (err) { throw new Error(`${name}: ${err instanceof Error ? err.message : err}`) } }
    const start = given.get('--from'), asked = given.get('--class')
    if (start === undefined) throw new Error('a window needs --from')
    if (asked !== undefined && asked !== 'gpu' && asked !== 'cpu') throw new Error(`--class is gpu or cpu, not "${asked}"`)
    cls = asked
    from = time('--from', start)
    to = time('--to', given.get('--to') ?? 'now')
    if (from >= to) throw new Error(`--from (${new Date(from).toISOString()}) must be before --to (${new Date(to).toISOString()})`)
  } catch (err) {
    console.error(`heavy overlap: ${err instanceof Error ? err.message : err} (${WINDOW_USAGE})`)
    return 2
  }
  // The tickets first: a job may finish between the reads.
  const live = liveTickets({ readOnly: true }), entries = readLog()
  const found = findWindowOverlaps(from, to, entries, live, { cls, now })
  if (given.has('--json')) { console.log(JSON.stringify(found, null, 2)); return 0 }
  const took = (ms: number) => (ms > 0 && ms < 1 ? '<1 ms' : ms > 0 && ms < 1000 ? `${Math.round(ms)} ms` : secs(ms))
  console.log([
    `Window  ${new Date(from).toISOString()} – ${new Date(to).toISOString()}  (${took(found.durationMs)})`,
    `     GPU busy ${took(found.gpuBusyMs)}, shared ${took(found.gpuSharedMs)}   CPU busy ${took(found.cpuBusyMs)}`,
    `Overlapping ${cls ? `${cls.toUpperCase()} ` : ''}jobs`,
    ...(found.jobs.length ? found.jobs.map((j) => `  ${took(j.overlapMs).padStart(9)}  ${j.cls} ${j.label || j.kind || j.cls}${j.alone ? ' [alone]' : j.exclusive ? ' [exclusive]' : ''}  ${j.id}  (${j.state})`) : ['  none']),
  ].join('\n'))
  return 0
}

/** What ran beside one job, or in a window of time (`overlapWindow`). Reads the queue and changes nothing in it. */
function overlap(args: string[]) {
  if (args.some((a) => /^--(?:from|to|class)(?:=|$)/.test(a))) return overlapWindow(args)
  const json = args.includes('--json'), [id, ...more] = args.filter((a) => a !== '--json')
  const unknown = [id, ...more].find((a) => a?.startsWith('-')) ?? more[0]
  if (!id || unknown !== undefined) {
    console.error(`heavy overlap: ${unknown !== undefined ? `unexpected argument "${unknown}"` : 'which job? No <id> given'} (node engine/heavy.ts overlap <id> [--json])`)
    return 2
  }
  // The tickets first: a job may finish between the reads.
  const live = liveTickets({ readOnly: true }), entries = readLog(), now = Date.now()
  const job = entries.findLast((e) => e.id === id) ?? live.find((t) => t.id === id)
  if (!job) { console.error(`heavy overlap: no job ${id} queued, running or logged`); return 1 }
  const found = findJobOverlaps(job, entries, live, now)
  if (json) {
    const { outsidePeakMb: peakMb = 0, outsidePeakCount: peakCount = 0, outsideLabels: labels = [], loadMax = null } = job
    const { outsideVramPeakMb: vramMb = 0, outsideGpuCount: count = 0, outsideGpuLabels: names = [] } = job
    console.log(JSON.stringify({
      ...found, outsideNoise: peakMb > 0 || loadMax !== null ? { peakMb, peakCount, labels, loadMax } : null,
      outsideGpu: vramMb > 0 ? { peakMb: vramMb, count, labels: names.map(gpuAppLabel) } : null, outsideGpuNote: outsideGpuNote(job),
    }, null, 2))
    return 0
  }
  const notes = [outsideNoiseNote(job), outsideGpuNote(job)].flatMap((note) => (note ? [note.replace(/^heavy: /, '')] : []))
  const flags = (j: { alone: boolean; exclusive: boolean }) => (j.alone ? ' [alone]' : j.exclusive ? ' [exclusive]' : '')
  const cls = found.cls.toUpperCase(), other = found.cls === 'gpu' ? 'CPU' : 'GPU'
  const list = (peers: typeof found.sameClass) => (peers.length ? peers.map((p) => `  ${secs(p.overlapMs).padStart(9)}  ${p.label || p.kind || p.cls}${flags(p)}  ${p.id}  (${p.state})`) : ['  none'])
  console.log([
    `${cls} job ${found.id}  ${found.label || found.kind || found.cls}${flags(found)}  (${found.state})`,
    `     ran ${secs(unionMs(runSpans(job, now)))}, ${secs(found.sharedMs)} of it beside other ${cls} jobs`,
    `Same-class overlaps (${cls})`, ...list(found.sameClass), `Other-class overlaps (${other})`, ...list(found.otherClass),
    ...notes,
  ].join('\n'))
  return 0
}

/** One process as /proc has it: its parent, its process group, its resident memory, its command line and the folder it runs in. `argv` is the command line as it was given: `cmd` cannot tell a space in an argument from one between two. */
export interface ProcEntry { pid: number; ppid: number; pgrp: number; rssMb: number; comm: string; cmd: string; argv?: string[]; cwd?: string }
/** Builds, tests and dev runs that no job of the queue started. `totalMb` and `count` are of them all, `procs` the largest. `cmd` is only the program and what it runs: other arguments may hold a secret. */
export interface OutsideQueueSummary { totalMb: number; count: number; procs: { pid: number; rssMb: number; label: string; cmd: string }[] }

/** Every process there is, or none on a host without /proc. What goes meanwhile, or is not ours to read, is left out. */
export function readProcSnapshot(root = process.env.VW_HEAVY_PROC || '/proc'): ProcEntry[] {
  let names: string[]
  try { names = readdirSync(root) } catch { return [] }
  const found: ProcEntry[] = []
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue
    try {
      // `pid (comm) state ppid pgrp ...`: a comm may hold spaces and parentheses, so it ends at the last one.
      const stat = readFileSync(`${root}/${n}/stat`, 'utf8'), end = stat.lastIndexOf(')')
      const [, ppid, pgrp] = stat.slice(end + 2).split(' ').map(Number)
      const kb = /^VmRSS:\s+(\d+)/m.exec(readFileSync(`${root}/${n}/status`, 'utf8'))?.[1]
      // (A kernel thread has no VmRSS; statm counts 4 KB pages.)
      const rssKb = kb !== undefined ? Number(kb) : Number(readFileSync(`${root}/${n}/statm`, 'utf8').split(' ')[1]) * 4
      const argv = readFileSync(`${root}/${n}/cmdline`, 'utf8').replace(/\0+$/, '').split('\0')
      found.push({
        pid: Number(n), ppid, pgrp, rssMb: Math.round(rssKb / 1024), comm: stat.slice(stat.indexOf('(') + 1, end), cmd: argv.join(' ').trim(), argv,
        // Read when asked for: that is of the few large ones.
        get cwd() { try { return readlinkSync(`${root}/${n}/cwd`) } catch { return undefined } },
      })
    } catch { /* gone meanwhile, or not ours */ }
  }
  return found
}

/** Agents, editors and the desktop, by the name of a program or script. Never by a whole command line: agents' scratch files are under /tmp/claude-<uid>/, so a test that reads one names an agent too. */
const DAEMON = /t3code|claude|codex|antigravity|language[-_]?server|tsserver|mcp|electron|quickshell|hyprland|^systemd|pipewire|^xdg-|firefox|obsidian|slack|discord/i
const BUILD_TOOL = /^(?:cargo|rustc|cc1|cc1plus|ld|lld|ld\.lld|rust-lld|wasm-opt|wasm-bindgen)$/
const BROWSER = /^(?:chrome|chromium|msedge|headless_shell|chrome-headless(?:-shell|-)?)$/
/** A test or bench that cargo built. */
const RUST_TEST = /(?:^|\/)target\/(?:[^/]+\/)+deps\/[^/]+$/
/** This repo's checkouts, caches and agents' scratch folders. */
const OURS = /(?:^|\/)(?:voxelwright[^/]*|\.cache\/vw-[^/]*|claude-\d+\/[^/]*voxelwright[^/]*)(?:\/|$)/
/** An agent's or editor's own folder in a home, but for the checkouts it keeps there. */
const AGENT_HOME = /\/\.(?:claude|codex|antigravity|vscode[^/]*)\/(?!worktrees\/)/
/** Options of node whose value may be the next word, so that it is not taken for the script. */
const NODE_VALUE = new Set(`-r -C --require --import --loader --experimental-loader --conditions --env-file --env-file-if-exists --input-type --title --icu-data-dir --openssl-config --tls-cipher-list --tls-keylog
  --allow-fs-read --allow-fs-write --watch-path --watch-kill-signal --unhandled-rejections --disable-warning --redirect-warnings --diagnostic-dir --dns-result-order --max-http-header-size --inspect-port --localstorage-file
  --cpu-prof-dir --cpu-prof-name --cpu-prof-interval --heap-prof-dir --heap-prof-name --heap-prof-interval --heapsnapshot-signal --heapsnapshot-near-heap-limit --report-dir --report-directory --report-filename --report-signal
  --bench-isolation --bench-name-pattern --bench-reporter --bench-reporter-destination --bench-samples --bench-warmup --build-sea --build-snapshot-config --disable-proto --experimental-package-map --experimental-sea-config
  --experimental-test-tag-filter --inspect-publish-uid --max-old-space-size-percentage --network-family-autoselection-attempt-timeout --process-timeout --trace-require-module --use-largepages --vfs-load
  --test-coverage-branches --test-coverage-functions --test-coverage-lines --test-random-seed --test-rerun-failures --trace-event-categories --trace-event-file-pattern --snapshot-blob --secure-heap --secure-heap-min --stack-trace-limit --v8-pool-size
  --test-name-pattern --test-skip-pattern --test-reporter --test-reporter-destination --test-concurrency --test-timeout --test-shard --test-global-setup --test-isolation --test-coverage-include --test-coverage-exclude`.split(/\s+/))
const CARGO_COMMANDS = new Set(['build', 'check', 'test', 'bench', 'run', 'clippy', 'doc', 'nextest', 'rustc', 'install', 'fmt'])

/** A path fit to show: one of plain characters alone. Whatever else an argument may be (a query, `KEY=value`, text) is not. */
const PLAIN_PATH = /^[\w.\/@+~-]+$/
/** A script fit to show: a file of code, or a package's own command, which has no extension. */
const isPlainScript = (path: string) => PLAIN_PATH.test(path) && (/[^/]\.[cm]?[jt]sx?$/.test(path) || /(?:^|\/)node_modules\/(?:.*\/)?[^/]+$/.test(path))

/** What node runs: its script and the word after it, or the option it runs without one (`-e`, `--test`), never with that option's value. */
function nodeScript(words: string[]) {
  let option = ''
  for (let i = 1; i < words.length; i++) {
    // Node takes --test_name_pattern for --test-name-pattern.
    const w = words[i].replace(/^--[^=]+/, (name) => name.replaceAll('_', '-')), script = w === '--' ? words[i + 1] : w.startsWith('-') ? null : words[i]
    // A script given as a URL (--entry-url) may be code, or have a query or fragment after its path.
    if (script !== null) return { script: /^[a-z][\w+.-]+:/i.test(script ?? '') ? '' : (script ?? '').split(/[?#]/)[0], next: words[w === '--' ? i + 2 : i + 1] ?? '', option }
    const inline = /^(?:-|-e|-p|-pe|--eval|--print|--run)(?:=|$)/.test(w)
    if (inline) return { script: '', next: '', option: w.split('=')[0] }
    if (w === '--test') option = w
    if (NODE_VALUE.has(w)) i++
  }
  return { script: '', next: '', option }
}

/** A short name for a build, test or dev process of this repo and the command to show for it, or null for any other. What it is and whose is told by its program, its script and its folder, never by its other arguments. */
function devProcess(p: ProcEntry, byPid: Map<number, ProcEntry>): { label: string; cmd: string } | null {
  // A browser, or a process that gave itself a title, has one text for all its arguments: its words are good for the browser's flags alone.
  const isTitle = (q: ProcEntry) => q.argv?.length === 1 && /\s/.test(q.argv[0])
  const wordsOf = (q: ProcEntry) => (q.argv && !isTitle(q) ? q.argv : q.cmd.split(/\s+/)), namesOf = (q: ProcEntry) => [basename(wordsOf(q)[0]), q.comm]
  const words = wordsOf(p), names = namesOf(p), program = words[0]
  /** The program as it was started, or `name` where that is a text of its own. */
  const shown = (name: string) => (PLAIN_PATH.test(program) && (BUILD_TOOL.test(names[0]) || BROWSER.test(names[0]) || /^(?:node|esbuild)$/.test(names[0]) || RUST_TEST.test(program)) ? program : name)
  if (names.some((n) => DAEMON.test(n))) return null
  /** In one of our folders, or a path in one. A bare name is found on the PATH. */
  const ours = (q: ProcEntry, path: string) => OURS.test(q.cwd ?? '') || (path.includes('/') && OURS.test(resolve(q.cwd ?? '/', path)))
  /** It, or the nearest process over it that `is` so. */
  const over = (is: (q: ProcEntry) => boolean, through: (q: ProcEntry) => boolean = () => true) => {
    const seen = new Set<number>()
    for (let q: ProcEntry | undefined = p; q && through(q) && !seen.has(q.pid); q = byPid.get(q.ppid)) { if (is(q)) return q; seen.add(q.pid) }
    return null
  }

  const tool = names.find((n) => BUILD_TOOL.test(n)), rustTest = RUST_TEST.test(program)
  if (tool || rustTest || names.includes('esbuild')) {
    // A crate from the registry is built in the registry's folder, under our cargo.
    if (!ours(p, program) && !over((q) => namesOf(q).includes('cargo') && ours(q, wordsOf(q)[0]))) return null
    const sub = tool === 'cargo' ? words.slice(1).find((w) => CARGO_COMMANDS.has(w)) : undefined
    const name = tool ?? (!rustTest ? 'esbuild' : PLAIN_PATH.test(program) ? basename(program).replace(/-[0-9a-f]{16}$/, '') : 'rust test')
    return { label: sub ? `cargo ${sub}` : name, cmd: sub ? `${shown(name)} ${sub}` : shown(name) }
  }

  const isBrowser = (q: ProcEntry) => namesOf(q).some((n) => BROWSER.test(n))
  if (isBrowser(p)) {
    const headless = (q: ProcEntry) => wordsOf(q).some((w) => /^--headless(?:=|$)/.test(w))
    // (By the folder of its profile, not by a page it was opened on.)
    const forTests = (q: ProcEntry) => headless(q) || /playwright/.test(wordsOf(q)[0]) || wordsOf(q).some((w) => /^--user-data-dir=.*(?:playwright|\/vw-|voxelwright)/.test(w))
    // The pages hold the memory, and only the browser over them is sure to have the flags.
    const top = over(forTests, isBrowser)
    if (!top) return null
    const label = /msedge/.test(program) ? 'msedge' : /^\/opt\/google\//.test(program) ? 'chrome' : 'chromium'
    return { label, cmd: `${shown(label)}${over(headless, isBrowser) ? ' --headless' : ''}` }
  }

  if (!names.some((n) => /^node(?:-MainThread)?$/.test(n))) return null
  const { script, next, option } = nodeScript(isTitle(p) ? words.slice(0, 1) : words), name = basename(script)
  if (!ours(p, script.includes('/') ? script : '')) return null
  // heavy.ts itself, waiting for a job, is the queue.
  if (/^heavy\.(?:ts|mjs)$/.test(name) || DAEMON.test(name) || AGENT_HOME.test(script) || /^[\w-]*mcp[\w-]*$/.test(next)) return null
  // A package's own script (…/node_modules/@scope/agent/cli.js) has the name in its folders.
  const pack = script.lastIndexOf('node_modules/')
  if (pack >= 0 && DAEMON.test(script.slice(pack))) return null
  const plain = isPlainScript(script)
  return { label: plain ? name : option ? `node ${option}` : 'node', cmd: [shown('node'), option, plain ? script : ''].filter(Boolean).join(' ') }
}

/** A process's place among the others. */
type ProcLinks = Pick<ProcEntry, 'pid' | 'ppid' | 'pgrp'>
/**
 * Tells whether a process is a job's of the queue, or `selfPid`'s. A job's processes are known by group and by parent (a
 * browser leads a group of its own), and its workbench daemon, which outlives its parent, by the job's state file.
 */
function ofQueue(live: Ticket[], byPid: Map<number, ProcLinks>, selfPid: number) {
  // Waiting jobs too: one may have begun since its ticket was read.
  const roots = new Set(live.flatMap((t) => [t.runner?.pid, t.exec?.pid, t.jobPid, ...jobDaemons(t.id)]).filter((n): n is number => !!n && n > 1))
  // A job leads its own group, which stays when it is gone itself.
  const groups = new Set(live.flatMap((t) => t.jobPid && t.jobPid > 1 ? [t.jobPid] : []))
  for (const pid of roots) { const g = byPid.get(pid)?.pgrp; if (g && g > 1) groups.add(g) }
  roots.add(selfPid)
  return (p: ProcLinks) => {
    const seen = new Set<number>()
    for (let q: ProcLinks | undefined = p; q && !seen.has(q.pid); q = byPid.get(q.ppid)) {
      // (Its parent by number too: the record of a job that is there may not have been read.)
      if (roots.has(q.pid) || roots.has(q.ppid) || groups.has(q.pgrp)) return true
      seen.add(q.pid)
    }
    return false
  }
}

/** The memory that heavy work outside the queue holds, for `status` to name: nothing here decides what may start. */
export function outsideQueueProcs(live: Ticket[], { procs = readProcSnapshot(), selfPid = process.pid, minMb = 256, maxEntries = 8 }: { procs?: ProcEntry[]; selfPid?: number; minMb?: number; maxEntries?: number } = {}): OutsideQueueSummary {
  const byPid = new Map(procs.map((p) => [p.pid, p])), known = ofQueue(live, byPid, selfPid)
  const found: OutsideQueueSummary['procs'] = []
  for (const p of procs) {
    if (p.rssMb < minMb || known(p)) continue
    const dev = devProcess(p, byPid)
    if (dev) found.push({ pid: p.pid, rssMb: p.rssMb, label: dev.label, cmd: dev.cmd.slice(0, 160) })
  }
  found.sort((a, b) => b.rssMb - a.rssMb || a.pid - b.pid)
  return { totalMb: found.reduce((sum, p) => sum + p.rssMb, 0), count: found.length, procs: found.slice(0, maxEntries) }
}

/** The line of `status` for it, or null while it is too little to hold a job back. */
export function formatOutsideQueue({ totalMb, count, procs }: OutsideQueueSummary): string | null {
  if (totalMb < 512) return null
  const shown = procs.slice(0, 5), more = count - shown.length
  return `outside queue (${count} ${count === 1 ? 'process' : 'processes'}, ${(totalMb / 1024).toFixed(1)} GB): ${shown.map((p) => `${p.rssMb} MB pid ${p.pid} ${p.label}`).join(', ')}${more > 0 ? `, +${more} more` : ''}`
}

/** GPU memory held by processes that no job of the queue started. `totalMb` and `count` are of them all, `procs` the largest. They are often someone's own programs, so the short name the kernel has for each is all that is ever read of one. */
export interface OutsideGpuSummary { totalMb: number; count: number; procs: { pid: number; vramMb: number; label: string }[] }

/** A process's short name if it is fit to show. One with a space, a path or anything else in it is not. */
const gpuAppLabel = (comm: unknown) => (typeof comm === 'string' && /^[A-Za-z0-9._-]+$/.test(comm) ? comm.slice(0, 40) : 'process')

/** The parent and group of every process, and nothing else of it: no command line is opened. */
function readProcLinks(root: string): ProcLinks[] {
  let names: string[]
  try { names = readdirSync(root) } catch { return [] }
  return names.flatMap((n) => {
    if (!/^\d+$/.test(n)) return []
    try {
      const stat = readFileSync(`${root}/${n}/stat`, 'utf8'), [, ppid, pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ').map(Number)
      return [{ pid: Number(n), ppid, pgrp }]
    } catch { return [] /* gone meanwhile */ }
  })
}

/** Who outside the queue holds GPU memory, or null where nvidia-smi does not say. Advice only: no rule of the queue reads it. */
export function outsideGpuProcs(live: Ticket[], { apps = readGpuApps(), procs, procDir = process.env.VW_HEAVY_PROC || '/proc', selfPid = process.pid, minMb = 256, maxEntries = 8 }: {
  apps?: GpuApp[] | null; procs?: (ProcLinks & { comm?: string })[]; procDir?: string; selfPid?: number; minMb?: number; maxEntries?: number
} = {}): OutsideGpuSummary | null {
  if (!apps) return null
  // (One process is listed once for each card or context it has.)
  const held = new Map<number, number>()
  for (const { pid, vramMb } of apps) held.set(pid, (held.get(pid) ?? 0) + vramMb)
  const large = [...held].filter(([, vramMb]) => vramMb >= minMb)
  if (!large.length) return { totalMb: 0, count: 0, procs: [] }
  const byPid = new Map((procs ?? readProcLinks(procDir)).map((p): [number, ProcLinks & { comm?: string }] => [p.pid, p])), known = ofQueue(live, byPid, selfPid)
  const comm = (pid: number) => { try { return byPid.get(pid)?.comm ?? readFileSync(join(procDir, String(pid), 'comm'), 'utf8').replace(/\n$/, '') } catch { return null } }
  const found = large.filter(([pid]) => !known(byPid.get(pid) ?? { pid, ppid: 0, pgrp: 0 })).map(([pid, vramMb]) => ({ pid, vramMb, label: gpuAppLabel(comm(pid)) }))
  found.sort((a, b) => b.vramMb - a.vramMb || a.pid - b.pid)
  return { totalMb: found.reduce((sum, p) => sum + p.vramMb, 0), count: found.length, procs: found.slice(0, maxEntries) }
}

/** The line for it, or null while it is too little to matter. How busy the card is says nothing of who keeps it so, and is not in it. */
export function formatOutsideGpu(summary: OutsideGpuSummary | null): string | null {
  if (!summary || summary.totalMb < 512) return null
  const { totalMb, count, procs } = summary, shown = procs.slice(0, 5), more = count - shown.length
  return `outside GPU (${count} ${count === 1 ? 'process' : 'processes'}, ${(totalMb / 1024).toFixed(1)} GB VRAM): ${shown.map((p) => `${p.vramMb} MB pid ${p.pid} ${p.label}`).join(', ')}${more > 0 ? `, +${more} more` : ''}`
}

/** The machine's load over the last minute, or null where it cannot be read. */
export function readLoad1m(procDir = process.env.VW_HEAVY_PROC || '/proc'): number | null {
  try {
    const first = readFileSync(join(procDir, 'loadavg'), 'utf8').trim().split(/\s+/)[0], load = Number(first)
    return first && Number.isFinite(load) && load >= 0 ? load : null
  } catch { return null }
}

/** The longest name of a process that is logged: a file's may be of any length. */
const LABEL_MAX = 80

/** Keeps the most that was seen of work outside the queue at each `look`, while job `t` runs. Goes on from what its earlier slices found. */
function watchOutside(t: Ticket) {
  let { outsidePeakMb = 0, outsidePeakCount = 0, loadMax } = t
  /** The most that one process of each name held. (Of an earlier slice only the names are known: they go last.) */
  const held = new Map((t.outsideLabels ?? []).map((label) => [label, 0]))
  return {
    look() {
      const load = readLoad1m()
      if (load !== null) loadMax = Math.max(loadMax ?? 0, Math.round(load * 10) / 10)
      try {
        // The job by what is known here too, in case its ticket cannot be read. The tickets before the processes: one that begins meanwhile is under its runner.
        const seen = outsideQueueProcs([...liveTickets({ readOnly: true }), t], { maxEntries: Infinity })
        outsidePeakMb = Math.max(outsidePeakMb, seen.totalMb)
        outsidePeakCount = Math.max(outsidePeakCount, seen.count)
        for (const { label: full, rssMb } of seen.procs) {
          const label = full.length > LABEL_MAX ? `${full.slice(0, LABEL_MAX - 1)}…` : full
          held.set(label, Math.max(held.get(label) ?? 0, rssMb))
        }
      } catch { /* advice only: the job goes on without it */ }
    },
    found(): OutsideNoise {
      const outsideLabels = [...held].sort(([a, aMb], [b, bMb]) => bMb - aMb || (a < b ? -1 : 1)).slice(0, 8).map(([label]) => label)
      return { ...(outsidePeakMb > 0 ? { outsidePeakMb, outsidePeakCount, outsideLabels } : {}), ...(loadMax !== undefined ? { loadMax } : {}) }
    },
  }
}

/** What to say of a timed job that builds or tests from outside the queue ran beside, or null: from 256 MB up, one process that `outsideQueueProcs` counts. Advice only: no rule of the queue reads it. */
export function outsideNoiseNote({ alone, exclusive, outsidePeakMb, outsidePeakCount, outsideLabels, loadMax }: OutsideNoise): string | null {
  const finite = (n: number | null | undefined): n is number => Number.isFinite(n)
  if (!(alone || exclusive) || !finite(outsidePeakMb) || outsidePeakMb < 256) return null
  const labels = outsideLabels ?? [], more = labels.length - 5
  const count = finite(outsidePeakCount) ? `, ${outsidePeakCount} ${outsidePeakCount === 1 ? 'proc' : 'procs'}` : ''
  const names = labels.length ? `: ${labels.slice(0, 5).join(', ')}${more > 0 ? `, +${more} more` : ''}` : ''
  return `heavy: note: unqueued Voxelwright work ran during this --${alone ? 'alone' : 'exclusive'} job (peak ${(outsidePeakMb / 1024).toFixed(1)} GB${count}${names}${finite(loadMax) ? `; max load ${loadMax}` : ''}) — timing may be noisy`
}

/** Keeps the most GPU memory that was seen held outside the queue at each `look`, while GPU job `t` runs. */
function watchOutsideGpu(t: Ticket) {
  const procDir = process.env.VW_HEAVY_PROC || '/proc', held = new Map<string, number>()
  let outsideVramPeakMb = 0, outsideGpuCount = 0
  return {
    look() {
      try {
        // The processes before and after nvidia-smi: a job's own that began or ended meanwhile would have no parent, and be taken for one outside. The earlier record counts, as it has the parent that may be gone since.
        const live = [...liveTickets({ readOnly: true }), t], before = readProcLinks(procDir), apps = readGpuApps({ fresh: true })
        const procs = apps?.length ? [...readProcLinks(procDir), ...before] : before, there = new Set(procs.map((p) => p.pid))
        // One that is in neither came and went meanwhile. Whose it was is not known, and it may be the job's: a program that stays is seen at the next look.
        const seen = outsideGpuProcs(live, { apps: apps && apps.filter(({ pid }) => there.has(pid)), procs, procDir, maxEntries: Infinity })
        if (!seen) return
        outsideVramPeakMb = Math.max(outsideVramPeakMb, seen.totalMb)
        outsideGpuCount = Math.max(outsideGpuCount, seen.count)
        for (const { label, vramMb } of seen.procs) held.set(label, Math.max(held.get(label) ?? 0, vramMb))
      } catch { /* advice only: the job goes on without it */ }
    },
    found(): OutsideGpu {
      const outsideGpuLabels = [...held].sort(([a, aMb], [b, bMb]) => bMb - aMb || (a < b ? -1 : 1)).slice(0, 8).map(([label]) => label)
      return outsideVramPeakMb > 0 ? { outsideVramPeakMb, outsideGpuCount, outsideGpuLabels } : {}
    },
  }
}

/** What to say of a GPU job that ran while processes outside the queue held 512 MB of GPU memory or more, or null. Not how busy the card was: the job itself keeps it so. */
export function outsideGpuNote({ outsideVramPeakMb: peakMb, outsideGpuCount: procs, outsideGpuLabels }: OutsideGpu): string | null {
  if (typeof peakMb !== 'number' || !Number.isFinite(peakMb) || peakMb < 512) return null
  const labels = (outsideGpuLabels ?? []).map(gpuAppLabel), more = labels.length - 5
  const count = Number.isFinite(procs) ? `, ${procs} ${procs === 1 ? 'proc' : 'procs'}` : ''
  const names = labels.length ? `: ${labels.slice(0, 5).join(', ')}${more > 0 ? `, +${more} more` : ''}` : ''
  return `heavy: note: GPU work outside the queue ran during this job (peak ${(peakMb / 1024).toFixed(1)} GB VRAM${count}${names}) — it may have run short of VRAM, and timing may be noisy`
}

/** What to say of a GPU job as it is submitted to a card too full for it, or null. Only when none of the queue runs: a later one does wait for GPU memory. */
export function submitVramAdvice(cls: JobClass, vramMb: number, headroomMb: number, live: Ticket[], vram: Vram | null, outsideGpu?: OutsideGpuSummary | null): string | null {
  const needMb = vramMb + headroomMb
  if (cls !== 'gpu' || !vram || !(vram.freeMb < needMb) || live.some((t) => t.cls === 'gpu' && t.state === 'running')) return null
  const outside = formatOutsideGpu(outsideGpu === undefined ? outsideGpuProcs(live) : outsideGpu)
  const fix = needMb > vram.totalMb ? `it and the headroom want ${needMb} MB, more than the card's ${vram.totalMb} MB` : `to wait for it, run node engine/heavy.ts wait-vram ${needMb} before submitting`
  return `heavy: note: only ${vram.freeMb} MB VRAM is free now${outside ? ` — ${outside}` : ''}; the first GPU job does not wait on VRAM: ${fix}`
}

/**
 * What to say of a `--ram` as it is submitted, by the line before it came, or null: that it is more than main memory has
 * to give while other jobs run, else that it is twice its kind's guess or more with no run to go by. `measured`: runs of
 * its label were, so the second is not said. Advice only: no rule of the queue reads it.
 */
export function submitBudgetAdvice(kind: string, label: string, reservedMb: number, { exclusive = false, alone = false }: { exclusive?: boolean; alone?: boolean }, live: Ticket[], cfgOrOverlap: boolean | Partial<Config>, ram: Ram | null, now = Date.now(), heldRam?: HeldRam, measured = false): string | null {
  if (!Object.hasOwn(KINDS, kind) || !Number.isFinite(reservedMb) || reservedMb <= 0) return null
  const k = KINDS[kind], budget = ramBudget(live, cfgOrOverlap, ram, now, heldRam)
  // (With none running the first job starts whatever it asks for.)
  if (budget && reservedMb > budget.availableForNewMb && live.some((o) => o.state === 'running')) {
    const then = alone ? 'this --alone job waits for running jobs to finish anyway and will hold back later jobs until it runs'
      : exclusive ? `this --exclusive job will wait on main memory and hold back later ${k.cls} jobs until it runs`
        : 'this job will wait on main memory until running jobs finish or release RAM'
    return `heavy: note: --ram ${reservedMb} MB exceeds current RAM budget (${budget.availableForNewMb} MB available; ${kind} default is ${k.ramMb} MB) — ${then}`
  }
  if (measured || reservedMb < 2 * k.ramMb) return null
  return `heavy: note: --ram ${reservedMb} MB for ${kind}${label ? ` ${label}` : ''} has no prior label history and is ${(reservedMb / k.ramMb).toFixed(1)}x the ${kind} default (${k.ramMb} MB) — omit --ram to use the default ${label ? 'and auto-size from runs' : '(add --label to auto-size from runs)'}`
}

const WAIT_VRAM_USAGE = 'node engine/heavy.ts wait-vram <mb> [--streak <n>] [--interval <sec>] [--max <sec>] [--json]'
/** How many readings in a row may fail once one was had: nvidia-smi is slow to answer on a busy card. */
const VRAM_MISSES = 3

/** Waits until the card has `<mb>` free, `--streak` readings in a row. It is not in the queue and holds nothing of it, so nobody waits behind it. */
async function waitVram(args: string[]) {
  const given = new Map<string, string>()
  let needMb: number, streak: number, intervalMs: number, maxMs: number
  try {
    for (let i = 0; i < args.length; i++) {
      const [name, inline] = args[i].split(/=(.*)/s), takesValue = ['--streak', '--interval', '--max'].includes(name)
      if (!takesValue && args[i] !== '--json' && args[i].startsWith('-')) throw new Error(`unexpected argument "${args[i]}"`)
      const key = takesValue || args[i] === '--json' ? name : '<mb>'
      if (given.has(key)) throw new Error(key === '<mb>' ? `unexpected argument "${args[i]}"` : `${key} given twice`)
      given.set(key, takesValue ? inline ?? args[++i] ?? '' : args[i])
    }
    const number = (name: string, or: number, ok: (n: number) => boolean, want: string) => {
      const raw = given.get(name)
      if (raw === undefined) return or
      const n = /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw) ? Number(raw) : NaN
      if (!Number.isFinite(n) || !ok(n)) throw new Error(`${name} is ${want}, not "${raw}"`)
      return n
    }
    if (!given.has('<mb>')) throw new Error('how much? No <mb> given')
    needMb = number('<mb>', 0, (n) => n > 0, 'a number of MB above 0')
    streak = number('--streak', 3, (n) => Number.isSafeInteger(n) && n > 0, 'a whole number above 0')
    intervalMs = number('--interval', 5, () => true, 'a number of seconds, 0 or more') * 1000
    maxMs = number('--max', Infinity, (n) => n > 0, 'a number of seconds above 0') * 1000
  } catch (err) {
    console.error(`heavy wait-vram: ${err instanceof Error ? err.message : err} (${WAIT_VRAM_USAGE})`)
    return 2
  }
  const json = given.has('--json'), began = Date.now()
  // A test's readings, one for each look, the last for all after it. One that is no number is a failed reading.
  const sequence = process.env.VW_HEAVY_VRAM_SEQ?.split(',')
  const read = (look: number): Vram | null => {
    if (!sequence) return probeGpuVram({ fresh: true })
    const freeMb = Number.parseInt(sequence[Math.min(look, sequence.length - 1)], 10), totalMb = Number(process.env.VW_HEAVY_VRAM_TOTAL_MB ?? 24564)
    return Number.isFinite(freeMb) ? { freeMb, totalMb, usedMb: Math.max(0, totalMb - freeMb), utilPct: null } : null
  }
  const outsideNow = () => outsideGpuProcs(liveTickets({ readOnly: true }), { apps: readGpuApps({ fresh: true }) })
  let reached = 0, misses = 0, said = -Infinity, vram: Vram | null = null
  const end = (code: number, text: string) => {
    const waitedMs = Date.now() - began, outsideGpu = vram ? outsideNow() : null, outside = code === STILL_GOING ? formatOutsideGpu(outsideGpu) : null
    if (json) console.log(JSON.stringify({ ok: code === 0, timedOut: code === STILL_GOING, needMb, streak, reached, waitedMs, vram, outsideGpu }))
    if (code === 2) console.error(`heavy wait-vram: ${text}`)
    else if (!json) console.log(`heavy: ${text} after ${secs(waitedMs)}${outside ? ` — ${outside}` : ''}`)
    return code
  }
  const late = () => Date.now() - began >= maxMs
  const timeout = () => end(STILL_GOING, `${vram?.freeMb ?? '?'} MB VRAM free and not ready in time (needs ${needMb} MB, ${reached}/${streak} readings)`)
  for (let look = 0; ; look++) {
    if (look && late()) return timeout()
    const seen = read(look)
    if (seen) {
      vram = seen
      misses = 0
      if (needMb > seen.totalMb) return end(2, `${needMb} MB is more than the card's ${seen.totalMb} MB`)
      // (nvidia-smi can take a second: a reading that came too late does not count.)
      if (late()) return timeout()
      reached = seen.freeMb >= needMb ? reached + 1 : 0
      if (reached >= streak) return end(0, `${seen.freeMb} MB VRAM free (needs ${needMb} MB, ${streak} ${streak === 1 ? 'reading' : 'readings in a row'})`)
    } else {
      reached = 0
      misses++
      if (!vram || misses >= VRAM_MISSES) { vram = null; return end(2, 'nvidia-smi does not say how much VRAM is free') }
    }
    if (late()) return timeout()
    if (!json && Date.now() - said > 30_000) {
      said = Date.now()
      const outside = formatOutsideGpu(outsideNow())
      console.log(`heavy: waiting for ${needMb} MB VRAM: ${vram.freeMb} MB free, ${reached}/${streak} readings${outside ? ` — ${outside}` : ''}`)
    }
    // (A longer timer than that would end at once.)
    await sleep(Math.min(intervalMs, Math.max(0, maxMs - (Date.now() - began)), 2 ** 31 - 1))
  }
}

/** Whether `cwd` is not in `worktree`: another checkout's heavy.ts was called from there. */
const cwdOutside = (worktree: string, cwd: string) => { const rel = relative(worktree, cwd); return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) }
/** Where a job was submitted from, in short: the checkout and the folder in it, or the folder alone when it is in none of that checkout. */
export function formatWhere(worktree: string, cwd: string) {
  if (cwdOutside(worktree, cwd)) return basename(cwd)
  const rel = relative(worktree, cwd)
  return rel ? `${basename(worktree)}/${rel}` : basename(worktree)
}

function status({ last = 10, json = false }: { last?: number; json?: boolean } = {}) {
  const live = liveTickets(), cfg = readConfig(), seen = lookAround('gpu', live, cfg), { vram, ram, now, heldRam, gpuTurns: turns, staleTurns } = seen
  const legacy = legacyLock(), done = last > 0 ? readLog().slice(-last) : []
  const maxTurns = Number(process.env.ENGINE_TURNS ?? 4), outsideQueue = outsideQueueProcs(live), outsideGpu = outsideGpuProcs(live)
  const budget = ramBudget(live, cfg, ram, now, heldRam)
  const running = live.filter((t) => t.state === 'running').map((t) => ({ ...t, nowRamMb: heldRam.get(t.id) ?? null, ramToComeMb: ramToCome(t, now, heldRam) }))
  // (A CPU job's runner does not look at the card.)
  const waiting = live.filter((t) => t.state !== 'running').map((t) => ({ ...t, waitReason: explainWait(t, live, cfg, { ...seen, vram: t.cls === 'gpu' ? vram : null }),
    blockingReady: blockedReadyBehind(t, live, cfg, seen).map((b) => ({ id: b.id, kind: b.kind, label: b.label, prio: b.prio })) }))
  if (json) { console.log(JSON.stringify({ ...cfg, maxTurns, vram, ram, ramBudget: budget, outsideQueue, outsideGpu, running, waiting, legacy, turns, staleTurns, last: done }, null, 2)); return }
  const where = (t: Ticket) => formatWhere(t.worktree, t.cwd)
  const name = (t: Pick<Ticket, 'kind' | 'label'> & Partial<Pick<Ticket, 'alone' | 'exclusive'>>) => `${jobName(t)}${t.alone ? ' [alone]' : t.exclusive ? ' [exclusive]' : ''}`
  const mode = cfg.overlap ? `up to ${cfg.gpuSlots} gpu + ${cfg.cpuSlots} cpu jobs (VRAM headroom ${cfg.vramHeadroomMb} MB)` : 'one heavy job at a time'
  const vramLine = vram ? `  VRAM: ${vram.usedMb}/${vram.totalMb} MB used (${vram.freeMb} MB free)${Number.isFinite(vram.utilPct) ? `, ${vram.utilPct}% util` : ''}` : ''
  const reserved = budget && budget.reservedToComeMb > 0 ? `, reserved ${budget.reservedToComeMb} MB -> ${budget.availableForNewMb} MB budget` : ''
  const ramLine = ram ? `  RAM: ${ram.freeMb} MB free (headroom ${cfg.ramHeadroomMb} MB${reserved})` : ''
  const out = [`heavy queue: ${mode}${vramLine}${ramLine}  (log ${LOG})`]
  out.push(`running (${running.length}):`)
  const doing = (t: Ticket) => (!t.started ? `first in line${t.turnTaken ? `, holding a GPU turn ${secs(now - t.turnTaken)}` : ''}, waiting ${secs(now - t.submitted)} so far for heavy.lock`
    : t.cls === 'gpu' && !t.turnAt ? `has heavy.lock, waiting for a GPU turn (${secs(now - t.submitted)} since it came)`
      : `waited ${secs((t.turnAt ?? t.started) - t.submitted)}, running ${secs(now - (t.turnAt ?? t.started))}`)
  const prio = (t: Ticket) => (t.prio ? `prio ${t.prio > 0 ? 'high' : 'low'}` : '')
  for (const t of running) out.push(`  ${t.id}  ${name(t)}  ${where(t)}  ${doing(t)}${ramNeed(t) > 0 ? `  ram ${t.nowRamMb ?? '?'}/${ramNeed(t)} MB` : ''}${t.prio ? `  ${prio(t)}` : ''}`)
  out.push(`waiting (${waiting.length}):`)
  waiting.forEach((t, i) => out.push(`  ${i + 1}. ${t.id}  ${name(t)}  ${where(t)}  waiting ${secs(now - t.submitted)}${t.vramMb ? ` vram ${t.vramMb} MB` : ''} ram ${ramNeed(t)} MB${t.prio ? ` ${prio(t)}` : ''} — ${t.waitReason ?? 'ready'}${t.blockingReady.length ? `; holding back ready: ${jobNames(t.blockingReady)}` : ''}`))
  const outside = formatOutsideQueue(outsideQueue)
  if (outside) out.push(outside)
  const onCard = formatOutsideGpu(outsideGpu)
  if (onCard) out.push(onCard)
  const others = (list: LockHolder[]) => list.filter((l) => !l.queue)
  out.push(`lanes still on flock (${LEGACY_LOCK}): ${others(legacy.held).map((l) => `holding pid ${l.pid} ${l.what.slice(0, 100)}`).join('; ') || 'none holding'}; ${others(legacy.waiting).length} waiting`)
  for (const l of others(legacy.waiting)) out.push(`    waiting pid ${l.pid} ${l.what.slice(0, 110)}`)
  out.push(`GPU turns (${turns.length}/${maxTurns}): ${turns.length ? '' : 'none held'}`)
  for (const h of turns) out.push(`  turn ${h.turn}: pid ${h.pid ?? '?'} since ${h.since ? secs(now - h.since) : '?'} ago: ${h.what.slice(0, 110)}`)
  if (staleTurns.length) out.push(`stale GPU turns (reclaimable, ${staleTurns.length}):`)
  for (const h of staleTurns) out.push(`  turn ${h.turn}: pid ${h.pid ?? '?'} (${h.reason}, since ${h.since ? secs(now - h.since) : '?'} ago): ${h.what.slice(0, 110)}`)
  out.push(`last ${done.length}:`)
  const why = (e: LogEntry) => { const reason = sanitizeReason(e.cancelReason, 60); return reason ? `  reason: ${reason}` : '' }
  for (const e of done) out.push(`  ${new Date(e.ended).toTimeString().slice(0, 8)}  ${e.how.padEnd(9)} exit ${String(e.code ?? '-').padEnd(3)} wait ${secs(e.waitMs).padEnd(8)} run ${secs(e.runMs).padEnd(8)} ${e.peakRamMb ?? e.peakRssMb ? `${((e.peakRamMb ?? e.peakRssMb)! / 1024).toFixed(1)} GB` : '-'}  ${name(e)}  ${basename(e.cwd && e.worktree && cwdOutside(e.worktree, e.cwd) ? e.cwd : e.worktree ?? '')}${why(e)}`)
  console.log(out.join('\n'))
}

/** Stops job `id`, or takes it out of the line. Exit code 1 if it is not there to be stopped; if it has ended, how it did is said. */
function cancel(id: string, reason?: string): number {
  const t = readTicket(id), because = (why: string | undefined) => (why ? `: ${why}` : '')
  if (!t) {
    const until = Date.now() + 2000, find = () => readLog().findLast((e) => e.id === id)
    let ended = find()
    // A job loses its ticket just before it is logged. (Of one that never was there is no folder, and no wait.)
    // By the clock from before the first look, and none begun after it: each reads the whole log, which can take a second.
    while (!ended && existsSync(jobDir(id))) {
      const left = until - Date.now()
      if (left > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, left))
      if (Date.now() >= until) break
      ended = find()
    }
    const why = sanitizeReason(ended?.cancelReason)
    console.log(`heavy: no live job ${id}${ended ? ` (already ended: ${ended.how}, exit ${ended.code ?? '-'}${why ? `; reason: ${why}` : ''})` : ''}`)
    return 1
  }
  const who = alive(t.runner) ? t.runner : alive(t.exec) ? t.exec : null
  // Also with no reason, and before the signal: the first cancel counts, however late the runner comes to it.
  let why: string | undefined
  try { why = acceptReason(id, reason) } catch (e) { console.error(`heavy: could not note the cancel of ${id}, it goes on without a reason: ${e instanceof Error ? e.message : e}`) }
  // It ended just now: say what became of it. (cancel.json is read only while there is a ticket, so what was left there can go.)
  const over = () => { const code = cancel(id, reason); rmSync(cancelFile(id), { force: true }); return code }
  if (!who) {
    const ended = withPeaks(t)
    if (!claimTicket(id)) return over()
    stopOrphanLocker(t)
    logJob(ended, null, 'cancelled', why)
    clearEnded(id)
    console.log(`heavy: ${id} removed${because(why)}`)
    return 0
  }
  if (!existsSync(ticketFile(id))) return over()
  try { process.kill(who.pid, 'SIGTERM') } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return over()
    throw e
  }
  if (!existsSync(ticketFile(id))) rmSync(cancelFile(id), { force: true })
  console.log(`heavy: ${id} cancelling (pid ${who.pid})${because(why)}`)
  return 0
}

/**
 * The arguments of a command that takes nothing but these: options with a value (`values`, as `--name value` or
 * `--name=value`), `flags`, and one `positional` if it is named, in any order. By name; anything else throws.
 */
function strictArgs(args: string[], { values = [], flags = [], positional }: { values?: string[]; flags?: string[]; positional?: string }) {
  const given = new Map<string, string>()
  for (let i = 0; i < args.length; i++) {
    const [name, inline] = args[i].split(/=(.*)/s), takesValue = values.includes(name)
    const key = takesValue ? name : flags.includes(args[i]) ? args[i] : args[i].startsWith('-') ? undefined : positional
    if (key === undefined || (key === positional && given.has(key))) throw new Error(`unexpected argument "${args[i]}"`)
    if (given.has(key)) throw new Error(`${key} given twice`)
    const value = takesValue ? inline ?? args[++i] : args[i]
    if (value === undefined) throw new Error(`${name} needs a value`)
    given.set(key, value)
  }
  if (positional && !given.get(positional)) throw new Error(`which job? No ${positional} given`)
  return given
}

/** Runs `cmd` with what `parse` makes of its arguments; what that throws is said on stderr with the usage, and the exit code is 2. */
function withArgs<T>(cmd: string, parse: () => T, run: (parsed: T) => number | Promise<number>) {
  let parsed: T
  try { parsed = parse() } catch (err) {
    console.error(`heavy ${cmd}: ${err instanceof Error ? err.message : err} (${COMMANDS[cmd].usage[0]})`)
    return 2
  }
  return run(parsed)
}
const statusArgs = (argv: string[]) => {
  const given = strictArgs(argv, { values: ['--last'], flags: ['--json'] }), raw = given.get('--last') ?? '10', last = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(last)) throw new Error(`--last is a whole number, 0 or more, not "${raw}"`)
  return { last, json: given.has('--json') }
}
/** What `--max <seconds>` says, in ms; anything but a number of seconds above 0 throws. */
const maxMsOf = (raw: string | undefined) => {
  const max = raw !== undefined && /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw) ? Number(raw) : NaN
  if (!(Number.isFinite(max) && max > 0)) throw new Error(raw === undefined ? '--max needs a value' : `--max is a number of seconds above 0, not "${raw}"`)
  return max * 1000
}
const waitArgs = (argv: string[]) => {
  const given = strictArgs(argv, { values: ['--max'], flags: ['--full'], positional: '<id>' })
  return { id: given.get('<id>')!, maxMs: given.has('--max') ? maxMsOf(given.get('--max')) : Infinity, full: given.has('--full') } // (Without one it has thrown.)
}
const cancelArgs = (argv: string[]) => {
  const given = strictArgs(argv, { values: ['--reason'], positional: '<id>' }), reason = sanitizeReason(given.get('--reason'))
  if (given.has('--reason') && !reason) throw new Error('--reason is empty')
  return { id: given.get('<id>')!, reason }
}

/** Parses `[--prio p] [--label l] [--vram mb] [--ram mb] [--cwd dir] [--exclusive] [--alone] [--max s] [--full] [--last n] [--json] [--help] [--] rest`. What comes after the first word that is none of these is `rest`, so a `--help` there is the job's own. */
export function parseHeavyArgs(argv: string[]) {
  const opts: HeavyFlags = {}, rest: string[] = []
  let i = 0, separated = false
  for (; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { i++; separated = true; break }
    const [name, given] = a.split(/=(.*)/s)
    if (name === '--prio' || name === '--label' || name === '--max' || name === '--last' || name === '--vram' || name === '--ram' || name === '--cwd') { opts[name.slice(2) as 'prio' | 'label' | 'max' | 'last' | 'vram' | 'ram' | 'cwd'] = given ?? argv[++i]; continue }
    if (name === '--input' || name === '--output') { (opts[`${name.slice(2)}s` as 'inputs' | 'outputs'] ??= []).push(given ?? argv[++i]); continue }
    if (a === '--json') { opts.json = true; continue }
    if (a === '--full') { opts.full = true; continue }
    if (a === '--exclusive') { opts.exclusive = true; continue }
    if (a === '--alone') { opts.alone = true; continue }
    if (a === '-h' || a === '--help') { opts.help = true; continue }
    break
  }
  rest.push(...argv.slice(i))
  return { opts, rest, separated }
}

/** The folder a job is to run in: that of `--cwd`, else this one. Throws on a `--cwd` with no folder a job can be started in. */
function jobCwd(opts: HeavyFlags) {
  if (!Object.hasOwn(opts, 'cwd')) return process.cwd()
  // (A `--` is the end of the options, which took the place of a value left out; a folder of that name is ./--.)
  const given = opts.cwd === '--' ? undefined : opts.cwd, dir = resolve(given ?? '')
  const usable = () => { try { accessSync(dir, constants.X_OK); return statSync(dir).isDirectory() } catch { return false } }
  if (!given || !usable()) throw new Error(`--cwd requires an existing directory${given ? `, not "${given}"` : ''}`)
  return dir
}
/** Whether a job could run `name` in `cwd`: an executable file by its path or in that folder, or a program on PATH. */
function runnable(name: string, cwd: string) {
  const executable = (path: string) => { try { accessSync(path, constants.X_OK); return statSync(path).isFile() } catch { return false } }
  return executable(resolve(cwd, name)) || (!name.includes('/') && (process.env.PATH ?? '/bin:/usr/bin').split(delimiter).some((dir) => executable(resolve(cwd, dir, name))))
}
/**
 * What is wrong with the command of a kind that takes a whole one, or null: none given, or an unknown option or a label
 * without its --label where the command should be, which would be run as it. After a `--` of heavy.ts's own the command
 * is as it was meant. A program that is not there, with no other sign of a mistake (`cpu no-such-tool --version`), is
 * let through: the job says so itself.
 */
function strayWord(kind: string, { rest, separated }: { rest: string[]; separated: boolean }, cwd: string): string | null {
  const [name, next] = rest
  // (The other kinds run a script of ours, whose own options may come first.)
  if (KINDS[kind].argv(rest)[0] !== name) return null
  if (name === undefined) return `heavy: ${kind} needs a command after --`
  if (separated || runnable(name, cwd)) return null
  if (name.startsWith('-')) return `heavy: unknown option "${name}" for heavy.ts ${kind} (see its --help)`
  const dashes = rest.includes('--')
  if (!dashes && (next === undefined || name.includes('/') || !runnable(next, cwd))) return null
  return `heavy: "${name}"${dashes ? ' before "--"' : ''} is not an executable — did you mean --label ${name} -- <cmd>?`
}
/** How long `heavy.ts <kind>` waits for its job and how much it prints of it. Throws on what is wrong, or is not for a job (`submit` does not wait). `--json` is let be: what is submitted is printed as JSON anyway. */
function waitOptions(opts: HeavyFlags, submitOnly: boolean) {
  const max = Object.hasOwn(opts, 'max')
  if (submitOnly && (opts.full || max)) throw new Error(`${opts.full ? '--full' : '--max'} is for waiting, and submit does not wait: give it to heavy.ts <kind> or heavy.ts wait <id>`)
  if (Object.hasOwn(opts, 'last')) throw new Error('--last is for heavy.ts status (an option of the job itself goes after --)')
  return { maxMs: max ? maxMsOf(opts.max) : Infinity, full: !!opts.full }
}

const QUEUE_FLAGS = '[--prio high|normal|low] [--label <text>] [--vram <mb>] [--ram <mb>] [--cwd <dir>] [--exclusive | --alone] [--input <path>]... [--output <path>]...'
/** What `submit` takes, and what a kind does, which waits too. */
const JOB_FLAGS = `${QUEUE_FLAGS} [--] <args...>`, KIND_FLAGS = `${QUEUE_FLAGS} [--max <seconds>] [--full] [--] <args...>`
const KIND_LIST = Object.entries(KINDS).map(([k, v]) => `${k} (${v.cls}${v.vramMb ? `, ${v.vramMb} MB` : ''}, ram ${v.ramMb} MB)`).join(', ')
const JOB_HELP = `  --prio high|normal|low   place in line (default normal)
  --label <text>           name of the job; without --ram, its last runs under this label say how much main memory to keep for it
  --vram <mb>              GPU memory to keep for it (default: its kind's)
  --ram <mb>               main memory to keep for it (default: its label's last runs, else its kind's)
  --cwd <dir>              the folder it runs in, and that a relative --input or --output is from (default: the current one)
  --exclusive              no other job of its class (gpu or cpu) beside it
  --alone                  no other job of the queue beside it
  --input, --output <path> a file it reads or writes, for its record (repeatable)
  --                       the end of these options: all after it is the job's own, a --help too
kinds: ${KIND_LIST}
bake, capture and fair take their script's arguments; the others take a whole command.`

/** The options of waiting for a job, of `wait` and of a kind. */
const WAIT_HELP = `  --max <seconds>   give up waiting after that long and exit ${STILL_GOING}: it is still queued or running, so wait again (default: no limit)
  --full            print all of its output, not the last ${TAIL_LINES} lines (of one over 8 MB only the first and last 2 MB are kept)`

/** Each command's help, and which of its options take a value: see `asksHelp`. */
const COMMANDS: Record<string, { usage: string[]; about: string; values?: string[] }> = {
  submit: { usage: [`node engine/heavy.ts submit <kind> ${JOB_FLAGS}`], about: `Puts a job in the queue, prints its id as JSON and returns at once.\n${JOB_HELP}` },
  wait: {
    usage: ['node engine/heavy.ts wait <id> [--max <seconds>] [--full]'], values: ['--max'],
    about: `Waits for a job to end, prints the last ${TAIL_LINES} lines of its output and exits with its code.
${WAIT_HELP}`,
  },
  status: {
    usage: ['node engine/heavy.ts status [--last <n>] [--json]'], values: ['--last'],
    about: `What runs, what waits and why, who holds the GPU turns, and the last jobs that ended.
  --last <n>   how many ended jobs to list (default 10, 0 for none)
  --json       the same as data`,
  },
  stats: {
    usage: ['node engine/heavy.ts stats [--since <dur>] [--json]'], values: ['--since'],
    about: `Wait and run times, how busy the queue was, and the longest and most over-reserved jobs.
  --since <dur>   how far back: a positive duration in s, m, h or d (30m, 2.5h, 7d), or all (default 1h)
  --json          the same as data`,
  },
  overlap: {
    usage: ['node engine/heavy.ts overlap <id> [--json]', WINDOW_USAGE], values: ['--from', '--to', '--class'],
    about: `Which jobs ran beside one job, or in a window of time, and for how long.
  --from, --to <time>   ISO-8601 with timezone, epoch ms, -<duration> (-10m) or now (--to is now unless given)
  --class gpu|cpu       list the jobs of this class alone
  --json                the same as data`,
  },
  'wait-vram': {
    usage: [WAIT_VRAM_USAGE], values: ['--streak', '--interval', '--max'],
    about: `Before submitting: waits until the card has <mb> MB free. Takes no place in the queue.
  --streak <n>       readings in a row that must have it (default 3)
  --interval <sec>   time between readings (default 5)
  --max <sec>        give up after that long and exit ${STILL_GOING} (default: no limit)
  --json             the outcome as data`,
  },
  cancel: {
    usage: ['node engine/heavy.ts cancel <id> [--reason <text>]'], values: ['--reason'],
    about: `Stops a running job, or takes a waiting one out of the queue. Exits with 1 if it is not there, and says how it ended if it has.
  --reason <text>   why, in one line (cut at 160 characters): for the log, the job's output, and who waits for it. The first one given counts`,
  },
  config: {
    usage: ['node engine/heavy.ts config [overlap on|off | gpu-slots <n> | cpu-slots <n> | vram-headroom <mb> | ram-headroom <mb>]'],
    about: `Prints the queue's settings as JSON, or changes one for the whole machine.
  overlap on|off       jobs side by side, or one at a time (off also sets both slots to 1)
  gpu-slots <n>        most GPU jobs at once (1 or more)
  cpu-slots <n>        most CPU jobs at once (1 or more)
  vram-headroom <mb>   GPU memory to leave free
  ram-headroom <mb>    main memory to leave free`,
  },
}

const USAGE = `usage:
  ${COMMANDS.submit.usage[0]}
  ${COMMANDS.wait.usage[0]}   (exit ${STILL_GOING}: still queued or running)
  node engine/heavy.ts <kind> [the options of submit] [--max <seconds>] [--full] [--] <args...>   (submit and wait)
  ${COMMANDS.status.usage[0]}
  ${COMMANDS.stats.usage[0]}   (default 1h, positive duration in s/m/h/d or all)
  ${COMMANDS.overlap.usage[0]}   (jobs that ran beside it, and for how long)
  ${WINDOW_USAGE}   (jobs that ran in that time; <time>: ISO-8601 with timezone, epoch ms, -<duration> or now)
  ${WAIT_VRAM_USAGE}   (before submitting: until that much GPU memory is free; takes no place in the queue; exit ${STILL_GOING}: not yet when --max was up)
  ${COMMANDS.cancel.usage[0]}
  ${COMMANDS.config.usage[0]}
  node engine/heavy.ts help [<command>|<kind>]   (or <command> --help)
kinds: ${KIND_LIST}`

/** The help of a command or a kind, or null where there is no such one. */
function helpFor(topic: string): string | null {
  if (Object.hasOwn(COMMANDS, topic)) return `usage: ${COMMANDS[topic].usage.join('\n       ')}\n${COMMANDS[topic].about}`
  if (!Object.hasOwn(KINDS, topic)) return null
  return `usage: node engine/heavy.ts ${topic} ${KIND_FLAGS}\n       node engine/heavy.ts submit ${topic} ...   (without waiting for it, so without --max and --full)\nPuts a ${topic} job in the queue, waits for it to end, prints the last ${TAIL_LINES} lines of its output and exits with its code.\n${WAIT_HELP}\n${JOB_HELP}`
}

/** What `cmd` is asked help on with a `--help` or `-h` of its own, or null: not one that is an option's value, or the job's. */
function asksHelp(cmd: string, argv: string[]): string | null {
  if (cmd === 'submit') {
    if (parseHeavyArgs(argv).opts.help) return cmd
    return Object.hasOwn(KINDS, argv[0] ?? '') && parseHeavyArgs(argv.slice(1)).opts.help ? cmd : null
  }
  if (Object.hasOwn(KINDS, cmd)) return parseHeavyArgs(argv).opts.help ? cmd : null
  if (!Object.hasOwn(COMMANDS, cmd)) return null
  for (let i = 0; i < argv.length && argv[i] !== '--'; i++) {
    if (argv[i] === '-h' || argv[i] === '--help') return cmd
    if (COMMANDS[cmd].values?.includes(argv[i])) i++
  }
  return null
}

async function main() {
  const [cmd, ...argv] = process.argv.slice(2)
  if (cmd === '_run') return runner(argv[0])
  if (cmd === '_exec') return exec(argv[0])
  if (!cmd || cmd === '--help' || cmd === '-h') { console.log(USAGE); return 0 }
  if (cmd === 'help') {
    const topic = argv[0], text = !topic || ['help', '--help', '-h'].includes(topic) ? USAGE : helpFor(topic)
    if (text === null) { console.error(`heavy help: unknown command or kind "${topic}"\n${USAGE}`); return 2 }
    console.log(text)
    return 0
  }
  // Before anything is read, waited for or changed.
  const asked = asksHelp(cmd, argv)
  if (asked) { console.log(helpFor(asked)); return 0 }
  if (cmd === 'stats') return stats(argv)
  if (cmd === 'overlap') return overlap(argv)
  if (cmd === 'wait-vram') return waitVram(argv)
  if (cmd === 'status') return withArgs(cmd, () => statusArgs(argv), (how) => { status(how); return 0 })
  if (cmd === 'wait') return withArgs(cmd, () => waitArgs(argv), ({ id, maxMs, full }) => waitFor(id, maxMs, full))
  if (cmd === 'cancel') return withArgs(cmd, () => cancelArgs(argv), ({ id, reason }) => cancel(id, reason))
  if (cmd === 'config') {
    if (!argv.length) { console.log(JSON.stringify(readConfig())); return 0 }
    if (argv[0] === 'overlap' && ['on', 'off'].includes(argv[1])) {
      const on = argv[1] === 'on'
      writeJson(CONFIG, on ? { ...readConfig(), overlap: true } : { ...readConfig(), overlap: false, gpuSlots: 1, cpuSlots: 1 })
      console.log(`heavy: overlap ${argv[1]}`)
      return 0
    }
    const keyMap: Record<string, keyof Config> = { 'gpu-slots': 'gpuSlots', 'cpu-slots': 'cpuSlots', 'vram-headroom': 'vramHeadroomMb', 'ram-headroom': 'ramHeadroomMb' }
    if (argv[0] in keyMap && /^\d+$/.test(argv[1] ?? '')) {
      const val = Number(argv[1])
      if (!argv[0].endsWith('-headroom') && val < 1) { console.log(USAGE); return 2 }
      writeJson(CONFIG, { ...readConfig(), [keyMap[argv[0]]]: val })
      console.log(`heavy: ${argv[0]} ${val}`)
      return 0
    }
    console.log(USAGE); return 2
  }
  const submitOnly = cmd === 'submit'
  const kind = submitOnly ? argv[0] : cmd
  if (!KINDS[kind]) { console.log(`heavy: unknown command or kind "${kind}"\n${USAGE}`); return 2 }
  const parsed = parseHeavyArgs(submitOnly ? argv.slice(1) : argv), { opts, rest } = parsed
  let cwd: string
  try { cwd = jobCwd(opts) } catch (err) { console.error(`heavy: ${err instanceof Error ? err.message : err}`); return 2 }
  const stray = strayWord(kind, parsed, cwd)
  if (stray) { console.error(stray); return 2 }
  let waiting: ReturnType<typeof waitOptions>
  try { waiting = waitOptions(opts, submitOnly) } catch (err) { console.error(`heavy ${cmd}: ${err instanceof Error ? err.message : err}`); return 2 }
  // A capture's asset, so its record names the bake's files it reads.
  let assetId: string | null = null
  if (kind === 'capture' && rest[0]) {
    try {
      const { WORKBENCH_SUITES, resolveWorkbenchSuite }: typeof import('./sf/workbench-suites.ts') = await import(pathToFileURL(join(WORKTREE, 'engine', 'sf', 'workbench-suites.ts')).href)
      assetId = resolveWorkbenchSuite(Object.hasOwn(WORKBENCH_SUITES, rest[0]) ? rest[0] : resolve(cwd, rest[0]), valueOf(rest, 'shots')).assetId
    } catch { /* a suite it cannot read: the folder alone */ }
  }
  // Looked at before it is submitted, as it may have begun to fill the card right after.
  const { cls, vramMb } = KINDS[kind]
  const cfg = readConfig(), liveBefore = liveTickets({ readOnly: true })
  const full = cls === 'gpu' ? submitVramAdvice(cls, opts.vram !== undefined ? Number(opts.vram) : vramMb, cfg.vramHeadroomMb, liveBefore, probeGpuVram()) : null
  const ramGiven = opts.ram !== undefined, label = opts.label ?? '', cmdArgv = KINDS[kind].argv(rest), measured = ramGiven && ramBefore(kind, label, cmdArgv) !== null
  const ramBeforeSubmit = ramGiven ? probeRam() : null, heldBefore = ramGiven ? readHeldRam(liveBefore) : undefined
  const job = submit(kind, rest, {
    prio: opts.prio ?? 'normal', label: opts.label ?? '',
    vramMb: opts.vram !== undefined ? Number(opts.vram) : null, ramMb: opts.ram !== undefined ? Number(opts.ram) : null, exclusive: !!opts.exclusive, alone: !!opts.alone, cwd,
    inputs: opts.inputs ?? [], outputs: opts.outputs ?? [], assetId,
  })
  console.log(JSON.stringify(job))
  // On stderr: what is read from stdout is the job alone.
  const pre = ramGiven ? submitRamAdvice(kind, opts.label ?? '', Number(opts.ram), readLog(), cmdArgv) : null
  if (pre) console.error(`heavy: note: --ram ${pre.reservedMb} MB for ${kind} ${opts.label} is ${(pre.reservedMb / pre.peakMb).toFixed(1)}x its recent peak (${pre.peakMb} MB); omit --ram to auto-size or pass --ram ${pre.suggestedMb}`)
  else if (ramGiven) {
    const budgetNote = submitBudgetAdvice(kind, label, Number(opts.ram), { exclusive: !!opts.exclusive, alone: !!opts.alone }, liveBefore, cfg, ramBeforeSubmit, Date.now(), heldBefore, measured)
    if (budgetNote) console.error(budgetNote)
  }
  if (full) console.error(full)
  if (submitOnly) return 0
  return waitFor(job.id, waiting.maxMs, waiting.full)
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  main().then((code) => { if (typeof code === 'number') process.exitCode = code }, (e) => { console.error(`heavy: ${e instanceof Error ? e.message : e}`); process.exitCode = 1 })
}
