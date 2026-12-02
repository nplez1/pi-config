#!/usr/bin/env node
/**
 * codemode-audit.mjs — measure how `codemode` is actually used, per session and per model.
 *
 * `extensions/codemode-nudge.ts` and the tool-selection directive both rest on one number:
 * how many `codemode` scripts wrap a single call. Measured 2026-12-02 it was 94 of 357 (26%)
 * across the 818 sessions on disk, and 93 of 314 (30%) across the 49 since 2026-11-15 — one of
 * those sessions spent 60 of them back to back with `bash` never called once. This script is
 * how that number gets re-taken, against the
 * same classifier the running extension uses — so a directive change or a nudge can be
 * judged instead of assumed.
 *
 * Read-only. It parses the session JSONL that pi already writes under
 * `~/.pi/agent/sessions`, so it sees exactly what the model did, not what we remember.
 *
 * Usage:
 *   node scripts/codemode-audit.mjs [--sessions <dir>] [--since <YYYY-MM-DD>] [--json]
 *
 * Notes on what it can and cannot see:
 *
 *   - A "wrapper" is the shipped classifier's verdict: exactly one `tools.<name>(` call site
 *     and no batching or result-handling. A compound shell command inside one `tools.bash`
 *     therefore counts as a wrapper, which is correct: plain `bash` would run it identically.
 *   - `tools.*` occurrences inside a shell string are counted as call sites. Nothing observed
 *     writes `tools.bash(` into a command, and a real parser is not worth the weight here.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { classifyScript } from "../dot-pi/agent/extensions/codemode-nudge.ts";

/** Session records are one JSON object per line; only assistant tool calls matter here. */
export function toolCalls(line) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return [];
  }
  const content = record?.message?.content;
  if (!Array.isArray(content)) return [];
  const model = record.message.model ?? record.message.modelId ?? null;
  return content
    .filter((block) => block?.type === "toolCall" && typeof block.name === "string")
    .map((block) => ({ name: block.name, arguments: block.arguments ?? {}, model }));
}

/** Per-session tally: what was called, how many scripts wrapped one call, and the worst streak. */
export function tally(text, { file = null } = {}) {
  const out = {
    file,
    model: null,
    calls: 0,
    codemode: 0,
    wrappers: 0,
    wrapperTools: {},
    bash: 0,
    reads: 0,
    maxStreak: 0,
    streak: 0,
  };
  for (const line of text.split("\n")) {
    for (const call of toolCalls(line)) {
      out.calls += 1;
      if (call.model) out.model = call.model;
      if (call.name === "bash") out.bash += 1;
      if (["read", "grep", "find", "ls"].includes(call.name)) out.reads += 1;
      if (call.name === "codemode" && typeof call.arguments.code === "string") {
        out.codemode += 1;
        const shape = classifyScript(call.arguments.code);
        if (shape.wrapper) {
          out.wrappers += 1;
          out.wrapperTools[shape.calls[0]] = (out.wrapperTools[shape.calls[0]] ?? 0) + 1;
          out.streak += 1;
          out.maxStreak = Math.max(out.maxStreak, out.streak);
          continue;
        }
      }
      out.streak = 0;
    }
  }
  return out;
}

/** Every `.jsonl` under a sessions dir, most recently touched last, optionally filtered by mtime. */
export function sessionFiles(dir, since = null) {
  const floor = since ? Date.parse(`${since}T00:00:00Z`) : null;
  const found = [];
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl")) {
        const stat = fs.statSync(full);
        if (floor === null || stat.mtimeMs >= floor) found.push({ full, mtime: stat.mtimeMs });
      }
    }
  };
  walk(dir);
  return found.sort((a, b) => a.mtime - b.mtime || a.full.localeCompare(b.full)).map((entry) => entry.full);
}

/** Totals across sessions, plus the rows worth reading. */
export function summarise(rows) {
  const totals = { sessions: 0, calls: 0, codemode: 0, wrappers: 0, bash: 0, reads: 0, maxStreak: 0, wrapperTools: {} };
  for (const row of rows) {
    totals.sessions += 1;
    for (const key of ["calls", "codemode", "wrappers", "bash", "reads"]) totals[key] += row[key];
    totals.maxStreak = Math.max(totals.maxStreak, row.maxStreak);
    for (const [tool, count] of Object.entries(row.wrapperTools)) {
      totals.wrapperTools[tool] = (totals.wrapperTools[tool] ?? 0) + count;
    }
  }
  totals.share = totals.codemode === 0 ? 0 : totals.wrappers / totals.codemode;
  return totals;
}

export function formatReport(totals, rows) {
  const pct = (value) => `${Math.round(value * 100)}%`;
  const tools = Object.entries(totals.wrapperTools)
    .sort((a, b) => b[1] - a[1])
    .map(([tool, count]) => `${tool} ${count}`)
    .join(", ");
  const lines = [
    `${totals.sessions} sessions, ${totals.calls} tool calls: ` +
      `bash ${totals.bash}, read/grep/find ${totals.reads}, codemode ${totals.codemode}`,
    `codemode wrappers: ${totals.wrappers} of ${totals.codemode} (${pct(totals.share)})${tools ? ` — ${tools}` : ""}`,
    `longest run of consecutive wrappers: ${totals.maxStreak}`,
  ];
  const active = rows.filter((row) => row.codemode > 0).sort((a, b) => b.wrappers - a.wrappers);
  if (active.length) {
    lines.push("");
    lines.push("file                                   model                    cm  wrap  bash  streak");
    for (const row of active) {
      const name = path.basename(row.file).slice(0, 37).padEnd(37);
      const model = String(row.model ?? "?").slice(0, 24).padEnd(24);
      lines.push(
        `${name} ${model} ${String(row.codemode).padStart(3)} ${String(row.wrappers).padStart(5)} ` +
          `${String(row.bash).padStart(5)} ${String(row.maxStreak).padStart(7)}`,
      );
    }
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const args = { sessions: path.join(os.homedir(), ".pi", "agent", "sessions"), since: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") args.json = true;
    else if (arg === "--sessions") args.sessions = argv[++i];
    else if (arg === "--since") args.since = argv[++i];
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("usage: node scripts/codemode-audit.mjs [--sessions <dir>] [--since <YYYY-MM-DD>] [--json]");
    return;
  }
  const rows = sessionFiles(args.sessions, args.since).map((file) =>
    tally(fs.readFileSync(file, "utf8"), { file }),
  );
  const totals = summarise(rows);
  console.log(args.json ? JSON.stringify({ totals, rows }, null, 2) : formatReport(totals, rows));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
