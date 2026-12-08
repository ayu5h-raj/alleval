import { expect, test } from "bun:test";
import { compare } from "../src/compare.ts";
import type { Baseline, Run } from "../src/types.ts";

const base: Baseline = {
  runId: "20261201-000000-base",
  experiment: "x",
  git: { sha: null, dirty: false },
  createdAt: "2026-12-01T00:00:00Z",
  summary: { evaluators: { a: { mean: 0.5, n: 2, skipped: 0, errors: 0 }, gone: { mean: 1, n: 1, skipped: 0, errors: 0 } }, overall: 0.75, verdict: "passed", reasons: [] },
  rows: {
    was_ok: { scores: { a: 1 } },
    was_bad: { scores: { a: 0 } },
    stays: { scores: { a: 1 } },
    dropped: { scores: { a: 1 } },
  },
};
const row = (id: string, a: number | null, error?: string) => ({ id, output: "", error, trace: [], ms: 0, scores: { a: { score: a } } });
const run = (partial: boolean): Run => ({
  id: "20261202-000000-cur0",
  experiment: "x",
  status: "finished",
  pid: 1,
  startedAt: "",
  git: { sha: null, dirty: false },
  rowsTotal: 4,
  ...(partial && { partial: true as const }),
  rows: [row("was_ok", 0.5), row("was_bad", 1), row("stays", null), row("fresh", 1), row("erred", 1, "boom")],
  summary: { evaluators: { a: { mean: 0.8, n: 4, skipped: 1, errors: 0 }, extra: { mean: 1, n: 1, skipped: 0, errors: 0 } }, overall: 0.8, verdict: "passed", reasons: [] },
});

test("compare: regressed, fixed, new, removed, evaluator deltas; errors fail, skips do not", () => {
  const d = compare(base, run(false));
  expect(d.regressed).toEqual(["was_ok"]);
  expect(d.fixed).toEqual(["was_bad"]);
  expect(d.new).toEqual(["fresh", "erred"]);
  expect(d.removed).toEqual(["dropped"]);
  expect(d.evaluators_added).toEqual(["extra"]);
  expect(d.evaluators_removed).toEqual(["gone"]);
  expect(d.overall.delta).toBeCloseTo(0.05);
  expect(d.evaluators.a!.delta).toBeCloseTo(0.3);
  expect(d.evaluators.gone).toEqual({ base: 1, now: null, delta: null });
  expect(d.evaluators.extra).toEqual({ base: null, now: 1, delta: null });
});

test("compare: a partial run does not report removed rows", () => {
  expect(compare(base, run(true)).removed).toEqual([]);
});

test("compare: a partial run has null deltas", () => {
  const d = compare(base, run(true));
  expect(d.overall).toEqual({ base: 0.75, now: 0.8, delta: null });
  expect(d.evaluators.a!.delta).toBeNull();
});

test("compare: an added or removed evaluator is not a regression", () => {
  const b: Baseline = { ...base, rows: { r: { scores: { a: 1, gone: 1 } } } };
  const r: Run = { ...run(false), rows: [{ id: "r", output: "", trace: [], ms: 0, scores: { a: { score: 1 }, extra: { score: 0 } } }] };
  const d = compare(b, r);
  expect(d.regressed).toEqual([]);
  expect(d.evaluators_added).toEqual(["extra"]);
  expect(d.evaluators_removed).toEqual(["gone"]);
});
