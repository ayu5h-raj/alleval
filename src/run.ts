// Run orchestration: rows -> target -> checks/judges -> .alleval/runs/<id>.json, rewritten after every row.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { rowFails, toBaseline } from "./compare.ts";
import { loadExperiment, runTarget, scoreCheck, summarize } from "./engine.ts";
import { judge, preflightJudges } from "./judge.ts";
import {
  DEFAULT_JUDGE_MODEL,
  type CheckArgs,
  type Evaluator,
  type Baseline,
  type Experiment,
  type JudgeEvaluator,
  type Row,
  type RowResult,
  type Run,
} from "./types.ts";

const RUN_ID = /^\d{8}-\d{6}-[0-9a-z]{4}$/;

export function newRunId(): string {
  const t = new Date().toISOString(); // 2026-12-09T01:02:03.456Z
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => (b % 36).toString(36)).join("");
  return `${t.slice(0, 10).replaceAll("-", "")}-${t.slice(11, 19).replaceAll(":", "")}-${rand}`;
}

const runsDir = (root: string) => join(root, ".alleval", "runs");
const runPath = (root: string, id: string) => join(runsDir(root), `${id}.json`);
// Sync write + rename: atomic on disk and never interleaved between concurrent rows.
function writeRun(root: string, run: Run) {
  const file = runPath(root, run.id);
  writeFileSync(`${file}.tmp`, JSON.stringify(run, null, 2));
  renameSync(`${file}.tmp`, file);
}

// Runs fn with at most `max` in flight; a finished call hands its slot straight to the next waiter.
export function limiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < max) active++;
    else await new Promise<void>((r) => waiting.push(r));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

function gitInfo(root: string): Run["git"] {
  try {
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, stderr: "ignore" });
    const head = git("rev-parse", "HEAD");
    if (!head.success) return { sha: null, dirty: false };
    return { sha: head.stdout.toString().trim(), dirty: git("status", "--porcelain").stdout.toString().trim() !== "" };
  } catch {
    return { sha: null, dirty: false }; // git not installed
  }
}

const isJudge = (ev: Evaluator): ev is JudgeEvaluator => typeof (ev as JudgeEvaluator).judge === "string";

async function runTrial(
  exp: Experiment,
  row: Row,
  timeoutMs: number,
  judgeSlot: ReturnType<typeof limiter>,
): Promise<RowResult> {
  const t = await runTarget(exp, row, timeoutMs);
  const base = { id: row.id, input: row.input, ...(row.expected_output !== undefined && { expected_output: row.expected_output }), output: t.output, ...(t.error !== undefined && { error: t.error }), trace: t.trace, ms: t.ms };
  if (t.output === null) {
    const scores = Object.fromEntries(exp.evaluators.map((ev) => [ev.name, { score: 0, reason: `target error: ${t.error}` }]));
    return { ...base, scores };
  }
  const args: CheckArgs = { input: row.input, output: t.output, expected_output: row.expected_output, metadata: row.metadata, trace: t.trace };
  const scores = await Promise.all(
    exp.evaluators.map((ev) => (isJudge(ev) ? judgeSlot(() => judge(ev.judge, args, ev.model)) : scoreCheck(ev, args))),
  );
  return { ...base, scores: Object.fromEntries(exp.evaluators.map((ev, i) => [ev.name, scores[i]!])) };
}

async function runRow(exp: Experiment, row: Row, timeoutMs: number, judgeSlot: ReturnType<typeof limiter>, trials: number): Promise<RowResult> {
  const all: RowResult[] = [];
  for (let i = 0; i < trials; i++) all.push(await runTrial(exp, row, timeoutMs, judgeSlot));
  return trials === 1 ? all[0]! : mergeTrials(exp.evaluators.map((e) => e.name), all);
}

// Scores are per-evaluator means; output, error and reasons come from one representative (first failing, else first) trial.
export function mergeTrials(evaluators: string[], all: RowResult[]): RowResult {
  const rep = all.find(rowFails) ?? all[0]!;
  const scores = Object.fromEntries(evaluators.map((name) => {
    const ss = all.map((t) => t.scores[name]!);
    const bad = ss.find((s) => s.error);
    if (bad) return [name, { ...bad, score: null }]; // keep the error's own reason
    const nums = ss.flatMap((s) => (s.score === null ? [] : [s.score]));
    return [name, { ...rep.scores[name]!, score: nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null }];
  }));
  const clean = all.filter((t) => !Object.values(t.scores).some((s) => s.error)); // judge errors are not flakiness
  return {
    ...rep,
    scores,
    trials: all.map(({ output, error, trace, ms, scores }) => ({ output, ...(error !== undefined && { error }), trace, ms, scores })),
    ...(new Set(clean.map(rowFails)).size > 1 && { flaky: true as const }),
  };
}

export interface RunOptions {
  runId?: string;
  rowIds?: string[];
  concurrency?: number;
  judgeConcurrency?: number; // default 8
  trials?: number; // runs per row (default: experiment's, else 1)
  onRow?: (run: Run) => void;
}

export async function runExperiment(
  root: string,
  name: string,
  opts: RunOptions = {},
): Promise<{ ok: true; run: Run } | { ok: false; errors: string[] }> {
  const id = opts.runId ?? newRunId();
  if (!RUN_ID.test(id)) return { ok: false, errors: [`invalid run id "${id}" (expected YYYYMMDD-HHMMSS-xxxx)`] };
  for (const k of ["concurrency", "judgeConcurrency", "trials"] as const) {
    if (opts[k] !== undefined && !(Number.isInteger(opts[k]) && opts[k]! > 0)) return { ok: false, errors: [`${k} must be a positive integer`] };
  }
  const loaded = await loadExperiment(root, name);
  if (!loaded.ok) return loaded;
  const { experiment: exp } = loaded;
  let rows = loaded.rows;
  if (rows.length === 0) return { ok: false, errors: [`${exp.dataset}: dataset has no rows`] };
  if (opts.rowIds) {
    const known = new Set(rows.map((r) => r.id));
    const unknown = opts.rowIds.filter((r) => !known.has(r));
    if (unknown.length) return { ok: false, errors: [`unknown row id(s): ${unknown.join(", ")}`] };
    const want = new Set(opts.rowIds);
    rows = rows.filter((r) => want.has(r.id));
  }
  const models = exp.evaluators.filter(isJudge).map((ev) => ev.model ?? DEFAULT_JUDGE_MODEL);
  if (models.length) {
    const err = await preflightJudges(models);
    if (err) return { ok: false, errors: [err] };
  }

  mkdirSync(runsDir(root), { recursive: true });
  const ignore = join(root, ".alleval", ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
  const file = runPath(root, id);
  if (existsSync(file)) return { ok: false, errors: [`run "${id}" already exists`] };

  const order = new Map(rows.map((r, i) => [r.id, i]));
  const run: Run = {
    id,
    experiment: name,
    status: "running",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    git: gitInfo(root),
    rowsTotal: rows.length,
    ...(opts.rowIds && { partial: true as const }),
    rows: [],
  };
  const save = () => {
    run.rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    writeRun(root, run);
  };

  try {
    save();
    const rowSlot = limiter(opts.concurrency ?? exp.concurrency ?? 1);
    const judgeSlot = limiter(opts.judgeConcurrency ?? 8);
    const timeoutMs = exp.timeoutMs ?? 120_000;
    const trials = opts.trials ?? exp.trials ?? 1;
    let failed: { e: unknown } | undefined;
    await Promise.all(
      rows.map((row) =>
        rowSlot(async () => {
          if (failed) return;
          try {
            run.rows.push(await runRow(exp, row, timeoutMs, judgeSlot, trials));
            save();
            opts.onRow?.(run);
          } catch (e) {
            failed ??= { e };
          }
        }),
      ),
    );
    if (failed) throw failed.e;
    run.summary = summarize(exp, run.rows, run.partial === true);
    run.status = "finished";
    run.finishedAt = new Date().toISOString();
    save();
    return { ok: true, run };
  } catch (e) {
    run.status = "crashed";
    run.error = e instanceof Error ? e.message : String(e);
    run.finishedAt = new Date().toISOString();
    save();
    throw e;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH"; // EPERM: alive, owned by someone else
  }
}

// A "running" run whose process is gone is reported as crashed (the file is left as is).
export function readRun(root: string, runId: string): Run | null {
  if (!RUN_ID.test(runId)) return null;
  let run: Run;
  try {
    run = JSON.parse(readFileSync(runPath(root, runId), "utf8"));
  } catch {
    return null; // missing or unreadable (writes are atomic, so this is a hand-edited or foreign file)
  }
  if (run.status === "running" && !pidAlive(run.pid)) run.status = "crashed";
  return run;
}

// For the CLI's process-level handlers: an error escaped runExperiment's own try (e.g. an unhandled rejection in user code).
export function markCrashed(root: string, runId: string, error: string): void {
  const run = readRun(root, runId);
  if (!run || run.status === "finished") return;
  writeRun(root, { ...run, status: "crashed", error, finishedAt: new Date().toISOString() });
}

// Run ids under the root, newest first.
export function listRunIds(root: string): string[] {
  let names: string[];
  try {
    names = readdirSync(runsDir(root));
  } catch {
    return [];
  }
  return names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter((id) => RUN_ID.test(id)).sort().reverse();
}

export function latestRun(root: string, experiment?: string): Run | null {
  for (const id of listRunIds(root)) {
    const run = readRun(root, id);
    if (run && (!experiment || run.experiment === experiment)) return run;
  }
  return null;
}

const baselinePath = (root: string, experiment: string) => join(root, "evals", `${experiment}.baseline.json`);

// Callers pass an experiment name already checked against discoverExperiments; basename is a second guard against path tricks.
export function readBaseline(root: string, experiment: string): Baseline | null {
  if (basename(experiment) !== experiment) return null;
  const file = baselinePath(root, experiment);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`evals/${experiment}.baseline.json is not valid JSON: ${(e as Error).message}`);
  }
}

// Saves scores of a finished, full, non-error run (default: the latest such run) as the experiment's baseline.
export function saveBaseline(root: string, experiment: string, runId?: string): { ok: true; baseline: Baseline; file: string } | { ok: false; error: string } {
  if (basename(experiment) !== experiment) return { ok: false, error: `invalid experiment "${experiment}"` };
  const run = runId ? readRun(root, runId) : listRunIds(root).map((id) => readRun(root, id)).find((r) => r?.experiment === experiment && r.status === "finished" && !r.partial) ?? null;
  if (!run) return { ok: false, error: runId ? `no run "${runId}"` : `no finished full run of "${experiment}" to use as a baseline` };
  if (run.experiment !== experiment) return { ok: false, error: `run ${run.id} belongs to "${run.experiment}", not "${experiment}"` };
  if (run.status !== "finished") return { ok: false, error: `run ${run.id} is ${run.status}, not finished` };
  if (run.partial) return { ok: false, error: `run ${run.id} is partial (a row subset); baseline needs a full run` };
  if (run.summary!.verdict === "error") return { ok: false, error: `run ${run.id} has verdict "error"; fix the setup and re-run first` };
  const baseline = toBaseline(run);
  const file = baselinePath(root, experiment);
  writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
  return { ok: true, baseline, file };
}
