// Pure (no Node imports): the browser bundle imports this too.
import type { Baseline, RowResult, Run } from "./types.ts";

// A row fails if it errored or any evaluator scored below 1; skips do not fail.
export const rowFails = (r: RowResult) =>
  r.error !== undefined || Object.values(r.scores).some((s) => s.error || (s.score !== null && s.score < 1));

export const toBaseline = (run: Run, createdAt = new Date().toISOString()): Baseline => ({
  runId: run.id,
  experiment: run.experiment,
  git: run.git,
  createdAt,
  summary: run.summary!,
  rows: Object.fromEntries(run.rows.map((r) => [r.id, { scores: Object.fromEntries(Object.entries(r.scores).map(([k, s]) => [k, s.score])) }])),
});

export interface Diff {
  baseline_run_id: string;
  overall: { base: number | null; now: number | null; delta: number | null };
  evaluators: Record<string, { base: number | null; now: number | null; delta: number | null }>;
  regressed: string[];
  fixed: string[];
  new: string[];
  removed: string[]; // always [] for a partial run
  evaluators_added: string[];
  evaluators_removed: string[];
}

// A partial run's means cover a row subset, so no delta is computed for it.
const d = (base: number | null | undefined, now: number | null | undefined, partial = false) => ({
  base: base ?? null,
  now: now ?? null,
  delta: partial || base == null || now == null ? null : now - base,
});

// Pass/fail over the given evaluators only; a skip (null) does not fail.
const passes = (s: Record<string, number | null>, keys: string[]) => keys.every((k) => s[k] == null || s[k]! >= 1);

// Rows are matched by id. A partial run only compares the rows it contains.
export function compare(base: Pick<Baseline, "runId" | "summary" | "rows">, run: Run): Diff {
  const cur = toBaseline(run).rows;
  const ids = Object.keys(cur);
  const bs = base.summary.evaluators;
  const rs = run.summary?.evaluators ?? {};
  const p = run.partial;
  // Only evaluators present in both rows decide pass/fail, so adding or removing an evaluator is not a regression.
  const common = (id: string) => Object.keys(base.rows[id]!.scores).filter((k) => k in cur[id]!.scores);
  const was = (id: string) => passes(base.rows[id]!.scores, common(id));
  const now = (id: string) => passes(cur[id]!.scores, common(id));
  return {
    baseline_run_id: base.runId,
    overall: d(base.summary.overall, run.summary?.overall, p),
    evaluators: Object.fromEntries([...new Set([...Object.keys(bs), ...Object.keys(rs)])].map((k) => [k, d(bs[k]?.mean, rs[k]?.mean, p)])),
    regressed: ids.filter((id) => base.rows[id] && was(id) && !now(id)),
    fixed: ids.filter((id) => base.rows[id] && !was(id) && now(id)),
    new: ids.filter((id) => !base.rows[id]),
    removed: p ? [] : Object.keys(base.rows).filter((id) => !cur[id]),
    evaluators_added: Object.keys(rs).filter((k) => !(k in bs)),
    evaluators_removed: Object.keys(bs).filter((k) => !(k in rs)),
  };
}
