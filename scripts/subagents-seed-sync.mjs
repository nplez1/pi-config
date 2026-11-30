#!/usr/bin/env node
/**
 * subagents-seed-sync.mjs — flow the SHARED keys of the seeded subagents.json
 * into this machine's live file, additively.
 *
 * `~/.pi/agent/subagents.json` is seeded once and machine-owned from then on, so
 * an edited seed otherwise reaches no machine that already ran the installer.
 * This fills in the keys a machine does not set at all and never overwrites one
 * it does: a per-agent `model`/`thinking` is that account's choice.
 *
 * `agy` is on the list even though it is a switch rather than a preference,
 * because it is not this machine's call in the way a display setting is:
 * `false` keeps `pi-subagents` from driving Google's Antigravity CLI, which is
 * billed against a Google account — and a ban on that account reaches the
 * mailbox behind it. That is a fleet-wide safety decision, which is why the seed
 * carries it and why both installers apply it through this one file instead of
 * an inline block each. An explicit `"agy": true` in a live file still wins:
 * delete the key to come back to the seed's answer.
 *
 * `enabled` is shared too — which agents exist is not an account property —
 * while `model` and `thinking` are, and are never filled in. The live file is
 * hand-editable, so a malformed entry is left exactly as it is rather than
 * crashing the install or being silently rewritten.
 *
 * Usage:
 *   node scripts/subagents-seed-sync.mjs --repo <repo> --home <home> [--dry-run]
 *   node scripts/subagents-seed-sync.mjs --repo <repo> --home <home> --mode dry-run
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LIVE_PATH = ".pi/agent/subagents.json";
export const SEED_PATH = "dot-pi/agent/subagents.json";

/**
 * Top-level keys the seed owns on every machine. `agy` leads the safety case in
 * the header comment; the display keys travel for the same reason `capture`
 * publishes them — a seed edit is meant to reach the machines already seeded.
 */
export const SHARED_KEYS = ["showModel", "showCost", "widgetMode", "agy"];

const isPlain = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Mutates `live`, returning it with the changes it made, so a caller can decide
 * whether anything is worth writing. `changes` is empty when the file already
 * carries every shared key.
 */
export function syncSharedKeys(live, seed) {
  const changes = [];
  for (const key of SHARED_KEYS) {
    if (!(key in seed)) continue;
    if (live[key] !== undefined) continue;
    live[key] = seed[key];
    changes.push(`${key} = ${JSON.stringify(seed[key])} (new)`);
  }
  // Kept even when empty: an absent key would read as "nothing shared here"
  // while the seed still holds overrides to publish.
  if (!isPlain(live.agentOverrides)) live.agentOverrides = {};
  const liveOverrides = live.agentOverrides;
  for (const [name, seedOverride] of Object.entries(
    isPlain(seed.agentOverrides) ? seed.agentOverrides : {},
  )) {
    const enabled = isPlain(seedOverride) ? seedOverride.enabled : undefined;
    if (enabled === undefined) continue;
    const existing = liveOverrides[name];
    if (existing === undefined) {
      liveOverrides[name] = { enabled };
      changes.push(`agentOverrides.${name}.enabled = ${enabled} (new agent)`);
    } else if (isPlain(existing) && existing.enabled === undefined) {
      existing.enabled = enabled;
      changes.push(`agentOverrides.${name}.enabled = ${enabled}`);
    }
  }
  return { live, changes };
}

export function main(argv = process.argv.slice(2)) {
  const flag = (name) => {
    const index = argv.indexOf(`--${name}`);
    return index === -1 ? undefined : argv[index + 1];
  };
  const repo = flag("repo");
  const home = flag("home") ?? os.homedir();
  const dryRun = argv.includes("--dry-run") || flag("mode") === "dry-run";
  if (!repo) {
    console.error("subagents-seed-sync: --repo is required");
    return 2;
  }

  const livePath = path.join(home, LIVE_PATH);
  const seedPath = path.join(repo, SEED_PATH);
  if (!fs.existsSync(livePath)) {
    console.log(`  skip     ${livePath} (missing)`);
    return 0;
  }
  if (!fs.existsSync(seedPath)) {
    console.log(`  skip     ${seedPath} (missing)`);
    return 0;
  }

  let live;
  let seed;
  try {
    live = JSON.parse(fs.readFileSync(livePath, "utf8"));
    seed = JSON.parse(fs.readFileSync(seedPath, "utf8"));
  } catch (error) {
    // A hand-edited file that no longer parses is the machine owner's to fix;
    // naming it beats a bare stack trace from an install that carried on.
    console.error(`  SKIP     ${livePath}: ${error.message}`);
    return 1;
  }
  if (!isPlain(live) || !isPlain(seed)) {
    console.error(`  SKIP     subagents.json must hold an object: ${isPlain(live) ? seedPath : livePath}`);
    return 1;
  }

  const { changes } = syncSharedKeys(live, seed);
  if (!changes.length) {
    console.log("  ok       already carries every shared key");
    return 0;
  }
  for (const change of changes) console.log(`  ${dryRun ? "would add" : "added   "} ${change}`);
  if (!dryRun) fs.writeFileSync(livePath, JSON.stringify(live, null, 2) + "\n");
  return 0;
}

// Realpath on both sides: macOS reaches a temp directory as /var/folders/... and
// /private/var/folders/..., and a plain href comparison then decides the script
// was imported and silently does nothing.
function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exit(main(process.argv.slice(2)));
}
