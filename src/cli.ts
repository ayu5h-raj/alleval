#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { discoverExperiments, loadExperiment, resolveRoot } from "./engine.ts";
import { compare, type Diff, rowFails } from "./compare.ts";
import { judge, preflightJudges } from "./judge.ts";
import { limiter, markCrashed, newRunId, readBaseline, readRun, runExperiment, saveBaseline } from "./run.ts";
import { DEFAULT_JUDGE_MODEL, type JudgeEvaluator, type Row, RowSchema, type RowResult, type Run } from "./types.ts";

const USAGE = `usage: alleval <command> [options]

commands:
  run <experiment>  run one experiment; exit 0 passed, 1 failed, 2 error
      --rows ID             only this row id (repeat for more)
      --run-id ID           explicit run id (YYYYMMDD-HHMMSS-xxxx)
      --concurrency N       rows in flight (default: experiment's, else 1)
      --judge-concurrency N judge calls in flight (default 8)
      --trials N            runs per row; scores are means, disagreeing rows are flaky
      --fail-on-regression  exit 1 if a row that passed in the baseline fails now
      --report PATH         write a GitHub-flavored Markdown report
  baseline <experiment>  save a finished full run as evals/<experiment>.baseline.json
      --run-id ID           run to save (default: latest finished full run)
  calibrate <experiment>  run each judge over its labeled examples and report agreement
      --json                print machine-readable JSON
  import <experiment> <file.jsonl>  append rows to the dataset; missing ids generated, duplicates skipped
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
  trials: { type: "string" },
  "fail-on-regression": { type: "boolean" },
  report: { type: "string" },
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
const extraOk = command === "import" ? 1 : 0;
if (extra.length > extraOk || (target && !["run", "baseline", "calibrate", "import"].includes(command))) fail(`unexpected argument "${extra[extraOk] ?? target}"`);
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

const failLines = (r: RowResult) =>
  Object.entries(r.scores).flatMap(([ev, sc]) => {
    if (!sc.error && (sc.score === null || sc.score >= 1)) return [];
    const reason = sc.reason ?? (sc.error ? "error" : `score ${+sc.score!.toFixed(2)}`);
    return [[ev, reason.length > 300 ? `${reason.slice(0, 297)}...` : reason] as const];
  });
const sign = (d: number | null) => (d === null ? "-" : `${d < 0 ? "-" : "+"}${Math.abs(d).toFixed(2)}`);
// Markdown-safe: a `|` would split a table cell and a `<` could open HTML.
const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/</g, "&lt;");
const fmt = (n: number | null) => (n === null ? "-" : n.toFixed(2));

function markdown(name: string, run: Run | null, errors: string[], diff: Diff | null): string {
  const s = run?.summary;
  const out = [`## alleval: ${name} - ${s?.verdict ?? "error"}`, ""];
  if (s) {
    out.push(`| evaluator | mean |${diff ? " vs baseline |" : ""}`, `|---|---|${diff ? "---|" : ""}`);
    const line = (n: string, mean: number | null, d?: Diff["overall"]) => `| ${esc(n)} | ${fmt(mean)} |${d ? ` ${sign(d.delta)} |` : ""}`;
    out.push(line("overall", s.overall, diff?.overall), ...Object.entries(s.evaluators).map(([n, e]) => line(n, e.mean, diff?.evaluators[n])), "");
  }
  const reasons = [...(s?.reasons ?? []), ...errors, ...(run?.error ? [run.error] : [])];
  if (reasons.length) out.push(...reasons.map((r) => `- ${esc(r.replace(/\s+/g, " "))}`), "");
  const ids = (title: string, list: string[]) => list.length && out.push(`**${title} (${list.length})**: ${list.slice(0, 20).map((i) => `\`${i}\``).join(", ")}${list.length > 20 ? ", ..." : ""}`, "");
  if (diff) {
    ids("Regressed vs baseline", diff.regressed);
    ids("Evaluators added", diff.evaluators_added);
    ids("Evaluators removed", diff.evaluators_removed);
  }
  const failing = (run?.rows ?? []).filter(rowFails).sort((a, b) => +!!diff?.regressed.includes(b.id) - +!!diff?.regressed.includes(a.id)); // regressed first: the 20-row cap must not hide them
  if (failing.length) out.push(`**Failing rows (${failing.length}${failing.length > 20 ? ", first 20 shown" : ""})**`, "");
  for (const row of failing.slice(0, 20)) {
    out.push(`- \`${row.id}\`${row.flaky ? " (flaky)" : ""}`);
    for (const [ev, reason] of failLines(row)) out.push(`  - ${esc(ev)}: ${esc(reason.replace(/\s+/g, " "))}`);
  }
  if (failing.length) out.push("");
  if (run) out.push(`run \`${run.id}\`${run.git.sha ? `, git \`${run.git.sha.slice(0, 7)}\`` : ""}`);
  return `${out.join("\n")}\n`;
}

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
  const report = (run: Run | null, errors: string[], diff: Diff | null) => values.report && writeFileSync(values.report, markdown(name, run, errors, diff));
  const crash = (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    markCrashed(root, runId, msg);
    report(readRun(root, runId), [msg], null);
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
    trials: count("trials", values.trials),
    onRow: (live: Run) => {
      const row = live.rows.find((r) => !seen.has(r.id))!;
      seen.add(row.id);
      console.error(`[${seen.size}/${live.rowsTotal}] ${row.id} ${rowStatus(row)}${row.flaky ? " flaky" : ""}`);
    },
  }).catch(crash);
  if (!result.ok) {
    for (const e of result.errors) console.error(`alleval: ${e}`);
    report(null, result.errors, null);
    return 2;
  }

  const { run } = result;
  const s = run.summary!;
  const names = Object.keys(s.evaluators);
  for (const line of table([
    ["evaluator", "mean", "n", "skipped", "errors"],
    ...names.map((n) => {
      const e = s.evaluators[n]!;
      return [n, fmt(e.mean), String(e.n), String(e.skipped), String(e.errors)];
    }),
  ])) console.log(line);
  console.log(`\noverall: ${fmt(s.overall)}  verdict: ${s.verdict}`);
  for (const r of s.reasons) console.log(`  - ${r}`);

  let base: ReturnType<typeof readBaseline>;
  try {
    base = readBaseline(root, name);
  } catch (e) {
    const msg = (e as Error).message;
    report(run, [msg], null);
    fail(msg);
  }
  const diff = base ? compare(base, run) : null;
  const skip = values["fail-on-regression"] && !base ? `no baseline for ${name}: regression gate skipped (save one with alleval baseline ${name})` : null;
  if (diff) {
    console.log(`\nvs baseline ${diff.baseline_run_id}:`);
    for (const [n, e] of [["overall", diff.overall] as const, ...Object.entries(diff.evaluators)]) console.log(`  ${n}: ${fmt(e.base)} -> ${fmt(e.now)} (${sign(e.delta)})`);
    for (const k of ["regressed", "fixed", "new", "removed", "evaluators_added", "evaluators_removed"] as const) if (diff[k].length) console.log(`  ${k}: ${diff[k].join(", ")}`);
  }

  const failing = run.rows.filter(rowFails);
  if (failing.length) console.log("\nfailing rows:");
  for (const row of failing) {
    console.log(`  ${row.id}${row.flaky ? " (flaky)" : ""}`);
    for (const [ev, reason] of failLines(row)) console.log(`    ${ev}: ${reason}`);
  }
  console.log(`\nrun: ${run.id}\nfile: ${join(root, ".alleval", "runs", `${run.id}.json`)}`);
  if (skip) console.log(`\n${skip}`);
  report(run, skip ? [skip] : [], diff);
  if (values["fail-on-regression"] && diff?.regressed.length && s.verdict !== "error") return 1;
  return s.verdict === "passed" ? 0 : s.verdict === "failed" ? 1 : 2;
}

async function cmdBaseline(name: string): Promise<number> {
  const names = (await discoverExperiments(root).catch(() => [])).map((e) => e.name);
  if (!names.includes(name)) fail(`unknown experiment "${name}". Available: ${names.join(", ") || "(none)"}`);
  const r = saveBaseline(root, name, values["run-id"]);
  if (!r.ok) fail(r.error);
  const { baseline: b } = r;
  console.log(`saved baseline ${b.runId} (overall ${fmt(b.summary.overall)}, ${Object.keys(b.rows).length} rows) to ${r.file}`);
  return 0;
}

async function cmdCalibrate(name: string): Promise<number> {
  const log = console.log;
  console.log = console.error; // a stray log in an eval file must not corrupt our output
  const l = await loadExperiment(root, name);
  if (!l.ok) fail(l.errors.join("\n"));
  const judges = l.experiment.evaluators.filter((e): e is JudgeEvaluator => "judge" in e && !!e.examples?.length);
  if (!judges.length) fail(`no judge evaluator in ${name} has examples (add examples: [{ output, expect: "pass" | "fail" }] to a judge)`);
  const bad = await preflightJudges(judges.map((j) => j.model ?? DEFAULT_JUDGE_MODEL));
  if (bad) fail(bad);
  const slot = limiter(8);
  const report = await Promise.all(judges.map(async (ev) => {
    const got = await Promise.all(ev.examples!.map((x) => slot(() => judge(ev.judge, { input: x.input, output: x.output, expected_output: x.expected_output, trace: x.trace ?? [] }, ev.model))));
    const items = got.map((s, index) => ({ index, expected: ev.examples![index]!.expect, got: s.error ? "error" : s.score === null ? "skip" : s.score === 1 ? "pass" : "fail", reason: s.reason ?? "" }));
    const judged = items.filter((x) => x.got === "pass" || x.got === "fail");
    const agreed = judged.filter((x) => x.got === x.expected).length;
    return { evaluator: ev.name, agreed, total: judged.length, agreement: judged.length ? agreed / judged.length : null, issues: items.filter((x) => x.got !== x.expected) };
  }));
  if (values.json) return log(JSON.stringify({ experiment: name, evaluators: report }, null, 2)), 0;
  for (const r of report) {
    log(`${r.evaluator}: ${r.agreed}/${r.total}${r.agreement === null ? "" : ` (${Math.round(r.agreement * 100)}%)`}`);
    for (const x of r.issues) log(`  example ${x.index}: ${x.got === "skip" || x.got === "error" ? x.got : "disagrees"}, expected ${x.expected}, got ${x.got}: ${x.reason}`);
  }
  return 0;
}

async function cmdImport(name: string, file: string): Promise<number> {
  const l = await loadExperiment(root, name);
  if (!l.ok) fail(l.errors.join("\n"));
  const dataset = resolve(dirname(l.path), l.experiment.dataset);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    fail((e as Error).message);
  }
  const ids = new Set(l.rows.map((r) => r.id));
  const errors: string[] = [];
  const fresh: Row[] = [];
  let dupes = 0;
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const at = `${file}:${i + 1}`;
    let s;
    try {
      s = JSON.parse(line) ?? {};
    } catch {
      return void errors.push(`${at}: invalid JSON`);
    }
    // A run-file row's `output` moves to metadata so the answer is kept for reference, never shown to the target.
    const parsed = RowSchema.safeParse({
      id: s.id ?? `imp-${createHash("sha256").update(JSON.stringify(s.input) ?? "").digest("hex").slice(0, 10)}`,
      input: s.input,
      expected_output: s.expected_output,
      description: s.description,
      metadata: s.output === undefined ? s.metadata : { ...s.metadata, source_output: s.output },
    });
    if (!parsed.success) {
      for (const iss of parsed.error.issues) errors.push(`${at}: ${iss.path.join(".")}: ${iss.message}`);
      return;
    }
    if (ids.has(parsed.data.id)) dupes++;
    else {
      ids.add(parsed.data.id);
      fresh.push(parsed.data);
    }
  });
  if (errors.length) {
    for (const e of errors) console.error(`alleval: ${e}`);
    return 2;
  }
  if (fresh.length) {
    const cur = existsSync(dataset) ? readFileSync(dataset, "utf8") : "";
    appendFileSync(dataset, (cur && !cur.endsWith("\n") ? "\n" : "") + fresh.map((r) => `${JSON.stringify(r)}\n`).join(""));
  }
  console.log(`imported ${fresh.length} rows into ${dataset} (${dupes} duplicates skipped)`);
  return 0;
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
  case "baseline":
    if (!target) fail("baseline needs an experiment name (see alleval --help)");
    process.exit(await cmdBaseline(target));
  case "calibrate":
    if (!target) fail("calibrate needs an experiment name (see alleval --help)");
    process.exit(await cmdCalibrate(target));
  case "import":
    if (!target) fail("import needs an experiment name (see alleval --help)");
    if (!extra[0]) fail("import needs a JSONL file: alleval import <experiment> <file.jsonl>");
    process.exit(await cmdImport(target, extra[0]));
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
