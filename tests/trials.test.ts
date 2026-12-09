import { expect, test } from "bun:test";
import { mergeTrials } from "../src/run.ts";
import type { RowResult, Score } from "../src/types.ts";

const trial = (output: string, scores: Record<string, Score>, error?: string): RowResult =>
  ({ id: "r", output, ...(error && { error }), trace: [], ms: 1, scores });

test("means, representative trial, flaky", () => {
  const m = mergeTrials(["a", "b"], [
    trial("good", { a: { score: 1 }, b: { score: null } }),
    trial("bad", { a: { score: 0, reason: "wrong" }, b: { score: null } }),
  ]);
  expect(m.output).toBe("bad"); // output and reason come from the same (failing) trial
  expect(m.scores.a).toEqual({ score: 0.5, reason: "wrong" });
  expect(m.scores.b).toEqual({ score: null }); // all skipped stays a skip
  expect(m.flaky).toBe(true);
  expect(m.trials).toHaveLength(2);
});

test("a judge error keeps its own reason, never mixes with a number, and is not flakiness", () => {
  const m = mergeTrials(["a"], [
    trial("x", { a: { score: 1, reason: "fine" } }),
    trial("x", { a: { score: null, error: true, reason: "529 overloaded" } }),
  ]);
  expect(m.scores.a).toEqual({ score: null, error: true, reason: "529 overloaded" });
  expect(m.flaky).toBeUndefined();
});

test("consistent trials are not flaky; a target error trial scores 0 in the mean", () => {
  expect(mergeTrials(["a"], [trial("x", { a: { score: 1 } }), trial("x", { a: { score: 1 } })]).flaky).toBeUndefined();
  const m = mergeTrials(["a"], [trial("x", { a: { score: 1 } }), trial("", { a: { score: 0, reason: "target error: boom" } }, "boom")]);
  expect(m.error).toBe("boom");
  expect(m.scores.a!.score).toBe(0.5);
  expect(m.flaky).toBe(true);
});
