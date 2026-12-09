import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { latestRun, newRunId, readRun, runExperiment } from "../src/run.ts";
import { DEFAULT_JUDGE_MODEL, type Run } from "../src/types.ts";
import { fake } from "./setup.ts";

const project = resolve(import.meta.dir, "fixtures/project");
const edge = resolve(import.meta.dir, "fixtures/edge");
const runs = join(project, ".alleval/runs");
const tmp = mkdtempSync(join(tmpdir(), "alleval-run-"));
afterAll(() => {
  rmSync(join(project, ".alleval"), { recursive: true, force: true });
  rmSync(join(edge, ".alleval"), { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

async function run(root: string, name: string, opts: Parameters<typeof runExperiment>[2] = {}): Promise<Run> {
  const r = await runExperiment(root, name, opts);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.run;
}
const onDisk = (root: string, id: string): Run => JSON.parse(readFileSync(join(root, ".alleval/runs", `${id}.json`), "utf8"));

test("newRunId is sortable and well-formed", () => {
  expect(newRunId()).toMatch(/^\d{8}-\d{6}-[0-9a-z]{4}$/);
  expect(newRunId().slice(0, 8)).toBe(new Date().toISOString().slice(0, 10).replaceAll("-", ""));
});

test("support: run file contents, dataset order, refund claim fails, valid JSON after every row", async () => {
  const seen: number[] = [];
  const r = await run(project, "support", {
    concurrency: 3,
    onRow: (live) => {
      const file = onDisk(project, live.id);
      expect(file.rows).toHaveLength(live.rows.length);
      seen.push(file.rows.length);
    },
  });
  expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
  const file = onDisk(project, r.id);
  expect(file).toEqual(JSON.parse(JSON.stringify(r)));
  expect(file).toMatchObject({ experiment: "support", status: "finished", pid: process.pid, rowsTotal: 6 });
  expect(file.partial).toBeUndefined();
  expect(file.finishedAt).toBeString();
  expect(file.git).toHaveProperty("sha");
  expect(file.git).toHaveProperty("dirty");
  expect(file.rows.map((x) => x.id)).toEqual(["order-status", "order-status-2", "refund-ok", "refund-ok-2", "refund-claimed-no-call", "greeting"]);
  const bad = file.rows.find((x) => x.id === "refund-claimed-no-call")!;
  expect(bad.input).toBeDefined(); // dataset input is stored on the row for the UI and get_run
  expect(bad.scores["refund-has-tool-call"]).toEqual({ score: 0 });
  expect(file.rows.filter((x) => x.scores["refund-has-tool-call"]!.score === 0)).toHaveLength(1);
  expect(file.summary).toMatchObject({ verdict: "passed", evaluators: { "cites-order-id": { mean: 1, n: 5, skipped: 1 } } });
  expect(readFileSync(join(project, ".alleval/.gitignore"), "utf8")).toBe("*\n");
  expect(readdirSync(runs).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("judged: FAKE_FAIL row scores 0 with model; crash row scores 0 with no judge call", async () => {
  const before = fake.requests.length;
  const r = await run(project, "judged");
  expect(fake.requests.length - before).toBe(4); // 5 rows, the crash row is never judged
  const byId = Object.fromEntries(r.rows.map((x) => [x.id, x]));
  expect(byId.rude!.scores.helpful).toEqual({ score: 0, reason: "fake judge says fail", model: DEFAULT_JUDGE_MODEL });
  expect(byId.greeting!.scores.helpful).toMatchObject({ score: 1, model: DEFAULT_JUDGE_MODEL });
  expect(byId.crash).toMatchObject({ output: null, error: "agent crashed" });
  expect(byId.crash!.scores).toEqual({
    helpful: { score: 0, reason: "target error: agent crashed" },
    short: { score: 0, reason: "target error: agent crashed" },
  });
  expect(r.summary!.evaluators.helpful).toEqual({ mean: 0.6, n: 5, skipped: 0, errors: 0 });
});

test("judge concurrency limit is respected", async () => {
  fake.delayMs = 100;
  fake.maxInFlight = 0;
  try {
    await run(project, "judged", { concurrency: 5, judgeConcurrency: 2 });
  } finally {
    fake.delayMs = 0;
  }
  expect(fake.maxInFlight).toBe(2);
});

test("rowIds filter keeps dataset order; unknown ids are listed", async () => {
  const r = await run(project, "support", { rowIds: ["greeting", "refund-ok"] });
  expect(r.rowsTotal).toBe(2);
  expect(r.partial).toBe(true);
  expect(r.rows.map((x) => x.id)).toEqual(["refund-ok", "greeting"]);
  expect(await runExperiment(project, "support", { rowIds: ["greeting", "nope", "nada"] })).toEqual({
    ok: false,
    errors: ["unknown row id(s): nope, nada"],
  });
});

test("bad options are rejected before running", async () => {
  expect(await runExperiment(project, "support", { runId: "../../x" })).toMatchObject({ ok: false });
  expect(await runExperiment(project, "support", { concurrency: 0 })).toMatchObject({ ok: false });
});

// A project outside any git repo, with a bad judge model and a plain experiment.
mkdirSync(join(tmp, "evals"));
writeFileSync(join(tmp, "evals/rows.jsonl"), '{"id":"a","input":"x"}\n{"id":"b","input":"y"}\n');
writeFileSync(
  join(tmp, "evals/badmodel.eval.ts"),
  `import { defineExperiment } from "alleval";
export default defineExperiment({ dataset: "rows.jsonl", target: (i) => String(i), passThreshold: 0, evaluators: [{ name: "j", judge: "ok", model: "fake-missing" }] });`,
);
writeFileSync(
  join(tmp, "evals/plain.eval.ts"),
  `import { defineExperiment } from "alleval";
export default defineExperiment({ dataset: "rows.jsonl", target: (i) => String(i), passThreshold: 0, evaluators: [{ name: "c", check: () => true }] });`,
);

test("preflight failure returns ok:false and writes no run file", async () => {
  const before = fake.requests.length;
  const r = await runExperiment(tmp, "badmodel");
  expect(r).toEqual({ ok: false, errors: ['judge model "fake-missing" not found (check the evaluator\'s model id)'] });
  expect(fake.requests.length).toBe(before);
  expect(existsSync(join(tmp, ".alleval"))).toBe(false);
});

test("outside a git repo: sha null, dirty false; .alleval/.gitignore created", async () => {
  const r = await run(tmp, "plain");
  expect(r.git).toEqual({ sha: null, dirty: false });
  expect(readFileSync(join(tmp, ".alleval/.gitignore"), "utf8")).toBe("*\n");
});

test("an exception escaping a row marks the run crashed and rethrows", async () => {
  const runId = newRunId();
  const p = runExperiment(tmp, "plain", { runId, onRow: () => { throw new Error("boom"); } });
  await expect(p).rejects.toThrow("boom");
  expect(onDisk(tmp, runId)).toMatchObject({ status: "crashed", error: "boom", rows: [{ id: "a" }] });
  expect(await runExperiment(tmp, "plain", { runId })).toEqual({ ok: false, errors: [`run "${runId}" already exists`] });
});

test("readRun / latestRun", async () => {
  const judged = latestRun(project, "judged")!;
  expect(judged.experiment).toBe("judged");
  expect(readRun(project, judged.id)).toEqual(judged);
  expect(readRun(project, "../../../etc/passwd")).toBeNull();
  expect(readRun(project, "20000101-000000-none")).toBeNull();
  expect(latestRun(project, "nope")).toBeNull();
  expect(latestRun(join(tmp, "no-such-dir"))).toBeNull();

  // a run whose process died mid-way
  const deadPid = Bun.spawnSync(["true"]).pid;
  const id = "20991231-235959-dead";
  const hand = { id, experiment: "support", status: "running", pid: deadPid, startedAt: "x", git: { sha: null, dirty: false }, rowsTotal: 6, rows: [] };
  const text = JSON.stringify(hand);
  writeFileSync(join(runs, `${id}.json`), text);
  expect(readRun(project, id)!.status).toBe("crashed");
  expect(latestRun(project)!.id).toBe(id);
  expect(latestRun(project, "support")!.status).toBe("crashed");
  expect(latestRun(project, "judged")!.id).toBe(judged.id);
  expect(readFileSync(join(runs, `${id}.json`), "utf8")).toBe(text); // not rewritten

  // our own pid is alive, so "running" stays "running"
  writeFileSync(join(runs, `${id}.json`), JSON.stringify({ ...hand, pid: process.pid }));
  expect(readRun(project, id)!.status).toBe("running");

  // a corrupt file reads as missing instead of throwing
  writeFileSync(join(runs, `${id}.json`), "{not json");
  expect(readRun(project, id)).toBeNull();
});

test("trials: an alternating row is flaky with mean scores; trials = 1 adds no fields", async () => {
  const r = await run(edge, "flaky", { trials: 2 });
  const ab = r.rows.find((x) => x.id === "a,b")!;
  expect(ab.flaky).toBe(true);
  expect(ab.scores.good!.score).toBe(0.5);
  expect(ab.trials!.map((t) => t.output).sort()).toEqual(["bad", "good"]);
  expect(r.rows.find((x) => x.id === "c")).toMatchObject({ scores: { good: { score: 1 } }, trials: [{ output: "good" }, { output: "good" }] });
  expect(r.rows.find((x) => x.id === "c")!.flaky).toBeUndefined();
  expect(r.summary).toMatchObject({ flaky: ["a,b"], verdict: "passed" });
  expect(r.summary!.reasons).toContain("1 flaky row: a,b");

  const one = onDisk(edge, (await run(edge, "flaky")).id);
  expect(one.rows.some((x) => "trials" in x || "flaky" in x)).toBe(false);
  expect("flaky" in one.summary!).toBe(false);
  expect(await runExperiment(edge, "flaky", { trials: 0 })).toMatchObject({ ok: false, errors: ["trials must be a positive integer"] });
});
