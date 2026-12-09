import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { discoverExperiments, loadExperiment, resolveRoot, runTarget, scoreCheck, summarize } from "../src/engine.ts";
import type { CheckArgs, CheckEvaluator, Experiment, Row, RowResult, Score } from "../src/types.ts";

const project = resolve(import.meta.dir, "fixtures/project");
const broken = resolve(import.meta.dir, "fixtures/broken");

describe("root and discovery", () => {
  test("resolveRoot precedence", () => {
    expect(resolveRoot("/a/b")).toBe("/a/b");
    process.env.ALLEVAL_ROOT = "/from/env";
    expect(resolveRoot()).toBe("/from/env");
    delete process.env.ALLEVAL_ROOT;
    expect(resolveRoot()).toBe(process.cwd());
  });
  test("discoverExperiments", async () => {
    expect((await discoverExperiments(project)).map((e) => e.name)).toEqual(["judged", "slow", "support"]);
    expect((await discoverExperiments(broken)).map((e) => e.name)).toEqual([
      "bad-config",
      "bad-dataset",
      "bad-example",
      "missing-dataset",
      "no-evaluators",
    ]);
  });
});

describe("loadExperiment", () => {
  test("valid fixture loads", async () => {
    const r = await loadExperiment(project, "support");
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(r.rows).toHaveLength(6);
    expect(r.experiment.evaluators.map((e) => e.name)).toEqual(["cites-order-id", "refund-has-tool-call"]);
  });
  test("unknown name lists available", async () => {
    const r = await loadExperiment(project, "../project/evals/support");
    expect(r).toEqual({ ok: false, errors: ['unknown experiment "../project/evals/support". Available: judged, slow, support'] });
  });
  const cases: [string, string[]][] = [
    ["bad-dataset", ["bad-dataset.jsonl:3: input is required", 'bad-dataset.jsonl:4: duplicate id "a"', "bad-dataset.jsonl:5: invalid JSON"]],
    ["bad-config", ["passThreshold must be a number in [0,1]", "duplicate evaluator name", "must have exactly one of check or judge", "weight must be > 0", "trials must be a positive integer"]],
    ["bad-example", ["examples[0].output must be a string", 'examples[0].expect must be "pass" or "fail"']],
    ["no-evaluators", ["evaluators must be a non-empty array"]],
  ];
  test("missing dataset file loads as zero rows", async () => {
    const r = await loadExperiment(broken, "missing-dataset");
    if (!r.ok) throw new Error(r.errors.join("\n"));
    expect(r.rows).toHaveLength(0);
  });
  test.each(cases)("broken: %s", async (name, expected) => {
    const r = await loadExperiment(broken, name);
    if (r.ok) throw new Error("expected failure");
    const text = r.errors.join("\n");
    for (const e of expected) expect(text).toContain(e);
    expect(text).not.toContain("    at ");
  });
});

const exp = (target: Experiment["target"]): Experiment => ({ dataset: "x", target, evaluators: [], passThreshold: 0 });
const row = (input: string, extra: Partial<Row> = {}): Row => ({ id: "r", input, ...extra });

describe("runTarget", () => {
  test("function target gets id, metadata, signal and no expected_output", async () => {
    let ctx: any;
    const r = await runTarget(
      exp((_i, c) => ((ctx = c), { output: "hi", trace: [{ type: "message", role: "a", text: "t" }] })),
      row("q", { expected_output: "secret", metadata: { k: 1 } }),
      1000,
    );
    expect(r).toMatchObject({ output: "hi", trace: [{ type: "message", role: "a", text: "t" }] });
    expect(r.error).toBeUndefined();
    expect(Object.keys(ctx).sort()).toEqual(["id", "metadata", "signal"]);
    expect(ctx.metadata).toEqual({ k: 1 });
  });
  test("fixture agent", async () => {
    const { runAgent } = await import("./fixtures/agent.ts");
    const r = await runTarget(exp((i) => runAgent(String(i))), row("Please refund order 5678"), 1000);
    expect(r.output).toContain("refunded");
    expect(r.trace[0]).toMatchObject({ type: "tool_call", name: "refund" });
  });
  test("thrown error", async () => {
    const { runAgent } = await import("./fixtures/agent.ts");
    const r = await runTarget(exp((i) => runAgent(String(i))), row("crash"), 1000);
    expect(r).toMatchObject({ output: null, error: "agent crashed", trace: [] });
  });
  test("timeout even when signal is ignored", async () => {
    const { runAgent } = await import("./fixtures/agent.ts");
    const t = performance.now();
    const r = await runTarget(exp((i) => runAgent(String(i))), row("sleep"), 200);
    expect(r).toMatchObject({ output: null, error: "timed out after 200ms" });
    expect(performance.now() - t).toBeLessThan(1000);
  });
  test("abort signal fires on timeout", async () => {
    let signal!: AbortSignal;
    await runTarget(exp((_i, c) => ((signal = c.signal), new Promise<string>(() => {}))), row("x"), 50);
    expect(signal.aborted).toBe(true);
  });
  test("non-string output", async () => {
    const r = await runTarget(exp(() => ({ output: 5 as never })), row("x"), 1000);
    expect(r).toMatchObject({ output: null, error: "target returned non-string output" });
  });
});

const args: CheckArgs = { input: "i", output: "o", trace: [] };
const ev = (check: CheckEvaluator["check"]): CheckEvaluator => ({ name: "c", check });

describe("scoreCheck", () => {
  const cases: [string, CheckEvaluator["check"], Score | { score: number; reasonHas: string }][] = [
    ["true", () => true, { score: 1 }],
    ["false", () => false, { score: 0 }],
    ["number", () => 0.25, { score: 0.25 }],
    ["object", () => ({ score: 0.5, reason: "meh" }), { score: 0.5, reason: "meh" }],
    ["null skips", () => null, { score: null }],
    ["async", async () => true, { score: 1 }],
    ["above 1", () => 1.5, { score: 0, reasonHas: "1.5" }],
    ["negative", () => -0.1, { score: 0, reasonHas: "-0.1" }],
    ["NaN", () => NaN, { score: 0, reasonHas: "NaN" }],
    ["object out of range", () => ({ score: 2 }), { score: 0, reasonHas: "2" }],
    ["throws", () => { throw new Error("boom"); }, { score: 0, reasonHas: "check threw: boom" }],
    ["rejects", async () => { throw new Error("nope"); }, { score: 0, reasonHas: "check threw: nope" }],
  ];
  test.each(cases)("%s", async (_n, check, want) => {
    const got = await scoreCheck(ev(check), args);
    if ("reasonHas" in want) {
      expect(got.score).toBe(want.score);
      expect(got.reason).toContain(want.reasonHas);
    } else expect(got).toEqual(want);
  });
});

describe("summarize", () => {
  const E = (name: string, o: Partial<Experiment["evaluators"][number]> = {}) => ({ name, check: () => true, ...o }) as CheckEvaluator;
  const X = (evaluators: CheckEvaluator[], passThreshold = 0.5): Experiment => ({
    dataset: "x",
    target: () => "",
    evaluators,
    passThreshold,
  });
  const R = (scores: Record<string, Score>): RowResult => ({ id: "r", output: "", trace: [], ms: 0, scores });
  const s = (score: number | null, extra: Partial<Score> = {}): Score => ({ score, ...extra });

  test("pass, skip excluded from mean", () => {
    const r = summarize(X([E("a")]), [R({ a: s(1) }), R({ a: s(0) }), R({ a: s(null) })]);
    expect(r.evaluators.a).toEqual({ mean: 0.5, n: 2, skipped: 1, errors: 0 });
    expect(r).toMatchObject({ overall: 0.5, verdict: "passed", reasons: [] });
  });
  test("weights", () => {
    const r = summarize(X([E("a", { weight: 3 }), E("b")], 0.7), [R({ a: s(1), b: s(0) })]);
    expect(r.overall).toBe(0.75);
    expect(r.verdict).toBe("passed");
  });
  test("minimumScore fail", () => {
    const r = summarize(X([E("a", { minimumScore: 0.9 }), E("b")], 0.1), [R({ a: s(0.5), b: s(1) })]);
    expect(r.verdict).toBe("failed");
    expect(r.reasons).toEqual(["a: mean 0.50 is below minimumScore 0.9"]);
  });
  test("threshold fail", () => {
    const r = summarize(X([E("a")], 0.8), [R({ a: s(1) }), R({ a: s(0) })]);
    expect(r.verdict).toBe("failed");
    expect(r.reasons).toEqual(["overall 0.50 is below passThreshold 0.8"]);
  });
  test("error verdict", () => {
    const r = summarize(X([E("a")]), [R({ a: s(1) }), R({ a: s(null, { error: true }) })]);
    expect(r.evaluators.a).toEqual({ mean: 1, n: 1, skipped: 0, errors: 1 });
    expect(r.verdict).toBe("error");
    expect(r.reasons[0]).toContain("a:");
  });
  test("n=0 verdict, evaluator excluded from overall", () => {
    const r = summarize(X([E("a"), E("b")]), [R({ a: s(1), b: s(null) })]);
    expect(r.evaluators.b).toEqual({ mean: null, n: 0, skipped: 1, errors: 0 });
    expect(r.overall).toBe(1);
    expect(r.verdict).toBe("error");
    expect(r.reasons).toEqual(["b: no rows scored"]);
  });
  test("partial: n=0 without errors keeps the verdict and adds a reason", () => {
    const r = summarize(X([E("a"), E("b")]), [R({ a: s(1), b: s(null) })], true);
    expect(r.verdict).toBe("passed");
    expect(r.reasons).toEqual(["b: no rows scored in this subset"]);
  });
  test("partial: errors still mean error", () => {
    const r = summarize(X([E("a")]), [R({ a: s(null, { error: true }) })], true);
    expect(r.verdict).toBe("error");
  });
  test("target-error rows (score 0) count", () => {
    const r = summarize(X([E("a")], 0.9), [R({ a: s(1) }), R({ a: s(0) })]);
    expect(r.verdict).toBe("failed");
  });
  test("throwing check scores 0 and fails, not errors", async () => {
    const bad = E("a", { check: () => { throw new Error("x"); } });
    const score = await scoreCheck(bad, args);
    const r = summarize(X([bad], 0.5), [R({ a: score })]);
    expect(r.verdict).toBe("failed");
  });
});
