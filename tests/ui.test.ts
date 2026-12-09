import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toBaseline } from "../src/compare.ts";
import type { Run, RowResult } from "../src/types.ts";
import { startUi } from "../src/ui/server.ts";

const root = mkdtempSync(join(tmpdir(), "alleval-ui-"));
mkdirSync(join(root, ".alleval/runs"), { recursive: true });
mkdirSync(join(root, "evals"));
// The dashboard must only glob eval files for names, never import them.
writeFileSync(join(root, "evals/support.eval.ts"), "throw new Error('the ui imported an eval file');\n");
writeFileSync(join(root, "evals/fresh.eval.ts"), "throw new Error('the ui imported an eval file');\n");

const row = (id: string, score: number): RowResult => ({
  id,
  output: `answer ${id}`,
  trace: [{ type: "tool_call", name: "lookup", input: { order: id }, output: { ok: true } }],
  ms: 12,
  scores: { cites: { score, reason: score ? "cited" : "no id" } },
});
const run = (id: string, rows: RowResult[], extra: Partial<Run> = {}): Run => {
  const mean = rows.reduce((s, r) => s + r.scores.cites!.score!, 0) / rows.length;
  return {
    id,
    experiment: "support",
    status: "finished",
    pid: 1,
    startedAt: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T10:00:00.000Z`,
    finishedAt: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}T10:00:05.000Z`,
    git: { sha: "0123456789abcdef", dirty: true },
    rowsTotal: rows.length,
    rows,
    summary: { evaluators: { cites: { mean, n: rows.length, skipped: 0, errors: 0 } }, overall: mean, verdict: mean >= 0.8 ? "passed" : "failed", reasons: [] },
    ...extra,
  };
};
const runs = [
  run("20261201-100000-aaaa", [row("a", 1), row("b", 0)]),
  run("20261202-100000-bbbb", [row("a", 0), row("b", 1)]),
  run("20261203-100000-cccc", [row("a", 1)], { partial: true }),
  run("20261204-100000-dddd", [], { experiment: "gone", status: "crashed", error: "boom", summary: undefined }),
];
for (const r of runs) writeFileSync(join(root, ".alleval/runs", `${r.id}.json`), JSON.stringify(r));

const server = startUi(root, 0);
afterAll(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});
const get = (path: string, init?: RequestInit) => fetch(new URL(path, server.url), init);

test("experiments: eval files and run-only experiments, latest run, trend skips partial runs", async () => {
  const res = await get("/api/experiments");
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.root).toBe(resolve(root));
  expect(body.experiments.map((e: { name: string }) => e.name)).toEqual(["fresh", "gone", "support"]);
  const [fresh, gone, support] = body.experiments;
  expect(fresh).toEqual({ name: "fresh", hasEval: true, runs: 0, latest: null, trend: [], regressed: null });
  expect(gone).toMatchObject({ hasEval: false, runs: 1, latest: { status: "crashed", verdict: null, overall: null } });
  expect(support).toMatchObject({ hasEval: true, runs: 3, trend: [0.5, 0.5] });
  expect(support.latest).toMatchObject({ id: "20261203-100000-cccc", verdict: "passed", overall: 1, partial: true, git: { sha: "0123456789abcdef", dirty: true } });
});

test("runs list is newest first with per-evaluator means; unknown experiments 404", async () => {
  const list = await (await get("/api/runs?experiment=support")).json();
  expect(list.map((r: { id: string }) => r.id)).toEqual(["20261203-100000-cccc", "20261202-100000-bbbb", "20261201-100000-aaaa"]);
  expect(list[1]).toEqual({
    id: "20261202-100000-bbbb", experiment: "support", status: "finished", startedAt: "2026-12-02T10:00:00.000Z", finishedAt: "2026-12-02T10:00:05.000Z",
    verdict: "failed", overall: 0.5, evaluators: { cites: 0.5 }, git: { sha: "0123456789abcdef", dirty: true }, partial: false, rowsTotal: 2, rowsDone: 2,
  });
  expect(await (await get("/api/runs?experiment=fresh")).json()).toEqual([]);
  expect((await get("/api/runs?experiment=nope")).status).toBe(404);
  expect((await get("/api/runs")).status).toBe(404);
});

test("full run by id; bad and traversal ids are rejected", async () => {
  expect(await (await get("/api/runs/20261201-100000-aaaa")).json()).toEqual(runs[0]!);
  for (const id of ["..%2F..%2Fetc", "..%2F..%2F..%2Fetc%2Fpasswd", "20261201-100000-zzzz", "x"]) {
    const res = await get(`/api/runs/${id}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "run not found" });
  }
});

test("api refuses a foreign Host header (DNS rebinding)", async () => {
  expect((await get("/api/experiments", { headers: { host: "evil.example" } })).status).toBe(403);
});

test("/ serves the page and its bundled script", async () => {
  const res = await get("/");
  expect(res.headers.get("content-type")).toContain("text/html");
  const page = await res.text();
  const src = page.match(/<script type="module"[^>]*src="([^"]+\.js)"/)?.[1];
  expect(src).toBeString();
  const js = await get(src!);
  expect(js.status).toBe(200);
  expect(await js.text()).toContain("/api/experiments");
  expect((await get("/nope")).status).toBe(404);
});

test("cli: alleval ui prints its URL and serves the API", async () => {
  const p = Bun.spawn([process.execPath, "src/cli.ts", "ui", "--root", root], { cwd: resolve(import.meta.dir, ".."), stderr: "pipe" });
  try {
    const reader = p.stderr.getReader();
    const line = new TextDecoder().decode((await reader.read()).value);
    const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
    expect(url).toBeString();
    expect((await (await fetch(`${url}api/experiments`)).json()).experiments).toHaveLength(3);
  } finally {
    p.kill();
    await p.exited;
  }
});

test("a corrupt baseline returns its error message, not a bare 500", async () => {
  writeFileSync(join(root, "evals/support.baseline.json"), "<<<<<<< merge conflict");
  const res = await get("/api/baseline?experiment=support");
  expect(res.status).toBe(500);
  expect((await res.json()).error).toContain("not valid JSON");
  expect((await (await get("/api/experiments")).json()).experiments[2].regressed).toBeNull(); // home still loads
  rmSync(join(root, "evals/support.baseline.json"));
});

test("experiments: regressed counts rows the latest run fails that pass in the saved baseline", async () => {
  // Baseline: a passes, b fails. Latest (partial) run has only a, scoring 0.
  writeFileSync(join(root, "evals/support.baseline.json"), JSON.stringify(toBaseline(runs[0]!)));
  const latest = run("20261205-100000-eeee", [row("a", 0)], { partial: true });
  writeFileSync(join(root, ".alleval/runs", `${latest.id}.json`), JSON.stringify(latest));
  try {
    const [, gone, support] = (await (await get("/api/experiments")).json()).experiments;
    expect(support.regressed).toBe(1);
    expect(gone.regressed).toBeNull(); // no baseline
  } finally {
    rmSync(join(root, "evals/support.baseline.json"));
    rmSync(join(root, ".alleval/runs", `${latest.id}.json`));
  }
});
