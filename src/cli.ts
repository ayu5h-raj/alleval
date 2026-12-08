#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { discoverExperiments, loadExperiment, resolveRoot } from "./engine.ts";
import { markCrashed, newRunId, runExperiment } from "./run.ts";
import type { RowResult, Run } from "./types.ts";

const USAGE = `usage: alleval <command> [options]

commands:
  run <experiment>  run one experiment; exit 0 passed, 1 failed, 2 error
      --rows ID             only this row id (repeat for more)
      --run-id ID           explicit run id (YYYYMMDD-HHMMSS-xxxx)
      --concurrency N       rows in flight (default: experiment's, else 1)
      --judge-concurrency N judge calls in flight (default 8)
  list              list experiments under the root
      --json                print {root, experiments} as JSON
  mcp               serve the MCP server over stdio
  ui                browse runs in a local web dashboard (read-only)
      --port N              port on 127.0.0.1 (default 4317, else a free one)

options:
  --root DIR        project root (default: $ALLEVAL_ROOT or cwd)
  -h, --help        show this help`;

function fail(msg: string): never {
  console.error(`alleval: ${msg}`);
  process.exit(2);
}

const OPTIONS = {
  root: { type: "string" },
  rows: { type: "string", multiple: true },
  "run-id": { type: "string" },
  concurrency: { type: "string" },
  "judge-concurrency": { type: "string" },
  json: { type: "boolean" },
  port: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
try {
  parsed = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true, strict: true });
} catch (e) {
  fail((e as Error).message);
}
const { values, positionals } = parsed;
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
const [command, target, ...extra] = positionals;
if (!command) {
  console.error(USAGE);
  process.exit(2);
}
if (extra.length || (target && command !== "run")) fail(`unexpected argument "${extra[0] ?? target}"`);
const root = resolveRoot(values.root);

function count(flag: string, v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) fail(`--${flag} must be a positive integer, got "${v}"`);
  return n;
}

const rowStatus = (r: RowResult) => {
  const scores = Object.values(r.scores);
  if (r.error !== undefined || scores.some((s) => s.error)) return "ERROR";
  if (scores.some((s) => s.score !== null && s.score < 1)) return "FAIL";
  return "ok";
};

// Left-aligns the first column, right-aligns the rest.
function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(widths[0]!) : c.padStart(widths[i]!))).join("  "));
}

async function cmdRun(name: string): Promise<number> {
  const rowIds = values.rows;
  if (rowIds?.includes("")) fail("--rows needs a row id");
  const runId = values["run-id"] ?? newRunId();
  // Errors that escape runExperiment (e.g. an unhandled rejection in user code) still mark the run crashed.
  const crash = (e: unknown) => {
    markCrashed(root, runId, e instanceof Error ? e.message : String(e));
    fail(`uncaught error: ${(e instanceof Error && e.stack) || String(e)}`);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  const seen = new Set<string>();
  const result = await runExperiment(root, name, {
    runId,
    rowIds,
    concurrency: count("concurrency", values.concurrency),
    judgeConcurrency: count("judge-concurrency", values["judge-concurrency"]),
    onRow: (live: Run) => {
      const row = live.rows.find((r) => !seen.has(r.id))!;
      seen.add(row.id);
      console.error(`[${seen.size}/${live.rowsTotal}] ${row.id} ${rowStatus(row)}`);
    },
  }).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
  if (!result.ok) {
    for (const e of result.errors) console.error(`alleval: ${e}`);
    return 2;
  }

  const { run } = result;
  const s = run.summary!;
  const names = Object.keys(s.evaluators);
  const fmt = (n: number | null) => (n === null ? "-" : n.toFixed(2));
  for (const line of table([
    ["evaluator", "mean", "n", "skipped", "errors"],
    ...names.map((n) => {
      const e = s.evaluators[n]!;
      return [n, fmt(e.mean), String(e.n), String(e.skipped), String(e.errors)];
    }),
  ])) console.log(line);
  console.log(`\noverall: ${fmt(s.overall)}  verdict: ${s.verdict}`);
  for (const r of s.reasons) console.log(`  - ${r}`);

  const failing = run.rows.filter((r) => rowStatus(r) !== "ok");
  if (failing.length) console.log("\nfailing rows:");
  for (const row of failing) {
    console.log(`  ${row.id}`);
    for (const [ev, sc] of Object.entries(row.scores)) {
      if (!sc.error && (sc.score === null || sc.score >= 1)) continue;
      const reason = sc.reason ?? (sc.error ? "error" : `score ${sc.score}`);
      console.log(`    ${ev}: ${reason.length > 300 ? `${reason.slice(0, 297)}...` : reason}`);
    }
  }
  console.log(`\nrun: ${run.id}\nfile: ${join(root, ".alleval", "runs", `${run.id}.json`)}`);
  return s.verdict === "passed" ? 0 : s.verdict === "failed" ? 1 : 2;
}

async function cmdList(): Promise<number> {
  const hasEvals = existsSync(join(root, "evals"));
  const found = hasEvals ? await discoverExperiments(root) : [];
  const log = console.log;
  console.log = console.error; // a stray log in an eval file must not corrupt our output
  const experiments: ({ name: string; rows: number; evaluators: number } | { name: string; errors: string[] })[] = [];
  for (const { name } of found) {
    const l = await loadExperiment(root, name);
    experiments.push(l.ok ? { name, rows: l.rows.length, evaluators: l.experiment.evaluators.length } : { name, errors: l.errors });
  }
  if (values.json) {
    log(JSON.stringify({ root, experiments }, null, 2));
    return 0;
  }
  log(`root: ${root}`);
  if (found.length === 0) {
    const hint = hasEvals ? "no *.eval.ts files" : "no evals/ directory";
    fail(`${hint} under ${root} (use --root DIR or run from a project directory)`);
  }
  const width = Math.max(...found.map((e) => e.name.length));
  for (const e of experiments) {
    const label = e.name.padEnd(width);
    log("errors" in e ? `${label}  error: ${e.errors.join("; ")}` : `${label}  ${e.rows} row${e.rows === 1 ? "" : "s"}  ${e.evaluators} evaluator${e.evaluators === 1 ? "" : "s"}`);
  }
  return 0;
}

switch (command) {
  case "run":
    if (!target) fail("run needs an experiment name (see alleval --help)");
    process.exit(await cmdRun(target));
  case "list":
    process.exit(await cmdList());
  case "mcp": {
    const { main } = await import("./mcp.ts");
    await main(root);
    process.exit(0);
  }
  case "ui": {
    const { startUi } = await import("./ui/server.ts");
    let server;
    try {
      server = startUi(root, count("port", values.port));
    } catch (e) {
      fail(`cannot listen on port ${values.port}: ${(e as Error).message}`);
    }
    console.error(`alleval ui: ${server.url} (root: ${root}, Ctrl+C to stop)`);
    break;
  }
  default:
    fail(`unknown command "${command}" (see alleval --help)`);
}
