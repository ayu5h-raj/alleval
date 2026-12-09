import { basename, dirname, resolve } from "node:path";
import * as api from "./index.ts";
import {
  RowSchema,
  type CheckArgs,
  type CheckEvaluator,
  type Experiment,
  type Row,
  type RowResult,
  type Score,
  type Summary,
  type TraceEvent,
} from "./types.ts";

export function resolveRoot(flag?: string): string {
  return resolve(flag || process.env.ALLEVAL_ROOT || process.cwd());
}

export async function discoverExperiments(root: string): Promise<{ name: string; path: string }[]> {
  const out: { name: string; path: string }[] = [];
  for await (const f of new Bun.Glob("*.eval.ts").scan({ cwd: resolve(root, "evals"), absolute: true })) {
    out.push({ name: basename(f, ".eval.ts"), path: f });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

let pluginRegistered = false;
function registerAlleval() {
  if (pluginRegistered) return;
  pluginRegistered = true;
  Bun.plugin({
    name: "alleval",
    setup(b) {
      b.module("alleval", () => ({ exports: api, loader: "object" }));
    },
  });
}

export type LoadResult =
  | { ok: true; experiment: Experiment; rows: Row[]; path: string }
  | { ok: false; errors: string[] };

const inUnit = (n: unknown) => typeof n === "number" && n >= 0 && n <= 1;
const posInt = (n: unknown) => Number.isInteger(n) && (n as number) > 0;

export async function loadExperiment(root: string, name: string): Promise<LoadResult> {
  const found = await discoverExperiments(root);
  const hit = found.find((e) => e.name === name);
  if (!hit) {
    const avail = found.map((e) => e.name).join(", ") || "(none)";
    return { ok: false, errors: [`unknown experiment "${name}". Available: ${avail}`] };
  }
  const file = basename(hit.path);
  registerAlleval();
  let exp: Experiment;
  try {
    exp = (await import(hit.path)).default;
  } catch (e) {
    return { ok: false, errors: [`${file}: failed to import: ${msg(e)}`] };
  }

  const errors: string[] = [];
  const err = (m: string) => errors.push(`${file}: ${m}`);
  if (!exp || typeof exp !== "object") return { ok: false, errors: [`${file}: default export must be defineExperiment({...})`] };
  if (typeof exp.dataset !== "string" || !exp.dataset) err("dataset must be a path string");
  if (typeof exp.target !== "function") err("target must be a function");
  if (!inUnit(exp.passThreshold)) err("passThreshold must be a number in [0,1]");
  if (exp.concurrency !== undefined && !posInt(exp.concurrency)) err("concurrency must be a positive integer");
  if (exp.timeoutMs !== undefined && !posInt(exp.timeoutMs)) err("timeoutMs must be a positive integer");
  if (exp.trials !== undefined && !posInt(exp.trials)) err("trials must be a positive integer");
  if (!Array.isArray(exp.evaluators) || exp.evaluators.length === 0) {
    err("evaluators must be a non-empty array");
  } else {
    const seen = new Set<string>();
    exp.evaluators.forEach((ev, i) => {
      const label = `evaluator ${ev?.name ? `"${ev.name}"` : `#${i + 1}`}`;
      if (!ev || typeof ev.name !== "string" || !ev.name) return err(`${label}: name is required`);
      if (seen.has(ev.name)) err(`${label}: duplicate evaluator name`);
      seen.add(ev.name);
      const hasCheck = "check" in ev && ev.check !== undefined;
      const hasJudge = "judge" in ev && ev.judge !== undefined;
      if (hasCheck === hasJudge) err(`${label}: must have exactly one of check or judge`);
      if (hasCheck && typeof (ev as CheckEvaluator).check !== "function") err(`${label}: check must be a function`);
      if (hasJudge && typeof (ev as { judge: unknown }).judge !== "string") err(`${label}: judge must be a rubric string`);
      const exs = (ev as { examples?: unknown }).examples;
      if (exs !== undefined) {
        if (!hasJudge || !Array.isArray(exs)) err(`${label}: examples must be an array on a judge evaluator`);
        else exs.forEach((x, j) => {
          if (typeof x?.output !== "string") err(`${label}: examples[${j}].output must be a string`);
          if (x?.expect !== "pass" && x?.expect !== "fail") err(`${label}: examples[${j}].expect must be "pass" or "fail"`);
          if (x?.trace !== undefined && !Array.isArray(x.trace)) err(`${label}: examples[${j}].trace must be an array`);
        });
      }
      if (ev.weight !== undefined && !(typeof ev.weight === "number" && ev.weight > 0)) err(`${label}: weight must be > 0`);
      if (ev.minimumScore !== undefined && !inUnit(ev.minimumScore)) err(`${label}: minimumScore must be in [0,1]`);
    });
  }
  if (errors.length) return { ok: false, errors };

  const dsPath = resolve(dirname(hit.path), exp.dataset);
  const dsName = basename(dsPath);
  const dsFile = Bun.file(dsPath);
  const rows: Row[] = [];
  const ids = new Map<string, number>();
  ((await dsFile.exists()) ? await dsFile.text() : "").split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const at = `${dsName}:${i + 1}`;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return void errors.push(`${at}: invalid JSON`);
    }
    const r = RowSchema.safeParse(json);
    if (!r.success) {
      for (const iss of r.error.issues) {
        const field = iss.path.join(".");
        // zod says "Invalid input: expected string, received undefined" for missing fields
        const missing = /received undefined/.test(iss.message);
        errors.push(`${at}: ${!field || iss.message.startsWith(field) ? iss.message : missing ? `${field} is required` : `${field}: ${iss.message}`}`);
      }
      return;
    }
    const prev = ids.get(r.data.id);
    if (prev !== undefined) return void errors.push(`${at}: duplicate id "${r.data.id}" (first seen on line ${prev})`);
    ids.set(r.data.id, i + 1);
    rows.push(r.data);
  });
  if (errors.length) return { ok: false, errors };
  return { ok: true, experiment: exp, rows, path: hit.path };
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function runTarget(
  experiment: Experiment,
  row: Row,
  timeoutMs: number,
): Promise<{ output: string | null; error?: string; trace: TraceEvent[]; ms: number }> {
  const start = performance.now();
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      reject(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  const done = (r: { output: string | null; error?: string; trace?: TraceEvent[] }) => ({
    output: r.output,
    ...(r.error !== undefined && { error: r.error }),
    trace: r.trace ?? [],
    ms: Math.round(performance.now() - start),
  });
  try {
    const res = await Promise.race([
      experiment.target(row.input, { id: row.id, metadata: row.metadata, signal: ctl.signal }),
      timeout,
    ]);
    const out = typeof res === "string" ? { output: res } : res;
    if (!out || typeof out.output !== "string") return done({ output: null, error: "target returned non-string output" });
    return done(out);
  } catch (e) {
    // Any target may attach the trace collected so far to its thrown error.
    const trace = (e as { trace?: unknown } | null)?.trace;
    return done({ output: null, error: msg(e), trace: Array.isArray(trace) ? trace : [] });
  } finally {
    clearTimeout(timer);
  }
}

export async function scoreCheck(evaluator: CheckEvaluator, args: CheckArgs): Promise<Score> {
  let r;
  try {
    r = await evaluator.check(args);
  } catch (e) {
    return { score: 0, reason: `check threw: ${msg(e)}` };
  }
  if (r === null) return { score: null };
  const reason = typeof r === "object" ? r.reason : undefined;
  const n = typeof r === "boolean" ? (r ? 1 : 0) : typeof r === "number" ? r : r?.score;
  if (typeof n !== "number" || Number.isNaN(n) || n < 0 || n > 1) {
    return { score: 0, reason: `invalid check score ${String(n)} (must be a number in [0,1])` };
  }
  return reason === undefined ? { score: n } : { score: n, reason };
}

export function summarize(experiment: Experiment, rows: RowResult[], partial = false): Summary {
  const evaluators: Summary["evaluators"] = {};
  const reasons: string[] = [];
  let sum = 0;
  let wsum = 0;
  let verdict: Summary["verdict"] = "passed";
  for (const ev of experiment.evaluators) {
    let total = 0, n = 0, skipped = 0, errors = 0;
    for (const row of rows) {
      const s = row.scores[ev.name];
      if (!s) continue;
      if (s.error) errors++;
      if (s.score === null) {
        if (!s.error) skipped++;
      } else {
        total += s.score;
        n++;
      }
    }
    const mean = n ? total / n : null;
    evaluators[ev.name] = { mean, n, skipped, errors };
    if (errors > 0) {
      verdict = "error";
      reasons.push(`${ev.name}: ${errors} row(s) could not be scored`);
    }
    if (n === 0 && errors === 0) {
      // A row subset may legitimately skip every row of an evaluator; only a full run treats that as broken.
      if (partial) reasons.push(`${ev.name}: no rows scored in this subset`);
      else {
        verdict = "error";
        reasons.push(`${ev.name}: no rows scored`);
      }
    }
    if (mean !== null) {
      const w = ev.weight ?? 1;
      sum += mean * w;
      wsum += w;
    }
  }
  const overall = wsum ? sum / wsum : null;
  // Flaky rows are informational only: their mean scores already carry the variance.
  const flaky = rows.some((r) => r.trials) ? rows.filter((r) => r.flaky).map((r) => r.id) : undefined;
  const done = (): Summary => {
    if (flaky?.length) reasons.push(`${flaky.length} flaky row${flaky.length === 1 ? "" : "s"}: ${flaky.join(", ")}`);
    return { evaluators, overall, verdict, reasons, ...(flaky && { flaky }) };
  };
  if (verdict === "error") return done();
  for (const ev of experiment.evaluators) {
    const mean = evaluators[ev.name]!.mean!;
    if (ev.minimumScore !== undefined && mean < ev.minimumScore) {
      verdict = "failed";
      reasons.push(`${ev.name}: mean ${mean.toFixed(2)} is below minimumScore ${ev.minimumScore}`);
    }
  }
  if (overall !== null && overall < experiment.passThreshold) {
    verdict = "failed";
    reasons.push(`overall ${overall.toFixed(2)} is below passThreshold ${experiment.passThreshold}`);
  }
  return done();
}
