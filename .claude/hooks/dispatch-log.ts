#!/usr/bin/env node
// PostToolUse hook (old-tracker #465, #377): appends one row to the shared
// dispatch log (~/.village/dispatch-log.jsonl, or VOXELWRIGHT_DISPATCH_LOG) for
// every delegate_task, t3_thread_launch, and native Agent call.
// Input is the hook payload on stdin (https://code.claude.com/docs/en/hooks).
// A logging failure never blocks the session: it prints to stderr and exits 0.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// What the harness sends, as far as this reads it. Nothing checks it: a field that is not what is said here is
// logged as it came, or throws and is reported at the end of this file.
type Options = Record<string, unknown> | { id: string; value: unknown }[];
interface Model { provider?: string; instanceId?: string; model?: string; options?: Options }
interface Target { driverKind?: string; providerInstanceId?: string; model?: string; options?: Options }
interface ToolInput {
  title?: string; description?: string; task?: string; prompt?: string; role?: string; subagent_type?: string;
  model?: string; options?: Options; target?: Target; modelSelection?: Model;
}
interface Block { type: string; text?: string }
interface Reply {
  content?: Block[]; providerInstanceId?: string; model?: string; options?: Options; taskId?: string; threadId?: string;
  link?: string; modelSelection?: Model;
}
type Response = string | Block[] | Reply | null | undefined;
interface Hook { tool_name?: string; tool_input?: ToolInput; tool_response?: Response; session_id?: string; cwd?: string }

// A row of the log.
interface Row {
  ts: string; via: string; role: string | null; issue: number | null; task: string | null;
  provider?: string | null; model?: string | null; effort?: unknown; taskId?: string | null; threadId?: string | null;
  link?: string | null; session?: string | null; cwd?: string | null;
}

// The MCP result may arrive as a JSON string, a content-block array, or an
// object with `content`; return the parsed object in every case.
function parseResponse(r: Response): Reply {
  if (typeof r === "string") {
    try { return JSON.parse(r); } catch { return {}; }
  }
  const blocks = Array.isArray(r) ? r : Array.isArray(r?.content) ? r.content : null;
  if (blocks) return parseResponse(blocks.filter((b) => b?.type === "text").map((b) => b.text).join(""));
  return (r as Reply | null | undefined) ?? {}; // (an array has gone the way above)
}

// Options come as {effort: "high"}, {thought_level: "high"}, or [{id: "thought_level", value: "high"}].
function effortOf(options: Options | null | undefined): unknown {
  const list: { id: string; value: unknown }[] = Array.isArray(options)
    ? options
    : Object.entries(options ?? {}).map(([id, value]) => ({ id, value }));
  return list.find((o) => /effort|thought[_-]?level/i.test(o.id))?.value ?? null;
}

const firstLine = (text: unknown) => {
  if (typeof text !== "string") return null;
  const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return line ? line.slice(0, 120) : null;
};

// "codex_2440..." -> "codex"; "claudeAgent" stays as it is.
const providerOf = (instance: string | undefined) => (instance ? String(instance).split("_")[0] : null);

try {
  const hook: Hook = JSON.parse(readFileSync(0, "utf8"));
  const input = hook.tool_input ?? {};
  const out = parseResponse(hook.tool_response);
  const tool = String(hook.tool_name ?? "").replace(/^mcp__t3-code__/, "");
  const title = input.title ?? input.description ?? firstLine(input.task ?? input.prompt) ?? null;
  const issueSource = [input.title, input.description, input.task, input.prompt].filter((s) => typeof s === "string").join("\n");
  const issue = Number(/#(\d+)/.exec(issueSource)?.[1]) || null;
  const row: Row = {
    ts: new Date().toISOString(),
    via: tool,
    role: input.role ?? input.subagent_type ?? null,
    issue,
    task: title,
  };

  if (tool === "delegate_task") {
    const t = input.target ?? {};
    Object.assign(row, {
      provider: t.driverKind ?? providerOf(t.providerInstanceId ?? out.providerInstanceId),
      model: t.model ?? out.model ?? null,
      effort: effortOf(t.options) ?? effortOf(out.options),
      taskId: out.taskId ?? null,
    });
  } else if (tool === "Agent") {
    Object.assign(row, {
      provider: "claudeAgent",
      model: input.model ?? "inherit",
      effort: effortOf(input.options),
    });
  } else {
    const m = input.modelSelection ?? out.modelSelection ?? {};
    Object.assign(row, {
      provider: m.provider ?? m.instanceId ?? null,
      model: m.model ?? null,
      effort: effortOf(m.options),
      threadId: out.threadId ?? null,
    });
  }
  row.link = out.link ?? null;
  row.session = hook.session_id ?? null;
  row.cwd = process.env.CLAUDE_PROJECT_DIR || hook.cwd || null;

  // Shared outside git worktrees so scripts/hygiene.sh never deletes dispatch history with merged worktrees.
  const logPath = process.env.VOXELWRIGHT_DISPATCH_LOG || join(homedir(), ".village", "dispatch-log.jsonl");
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, JSON.stringify(row) + "\n");
} catch (err) {
  console.error(`dispatch-log hook: ${(err as Error).message}`);
}
