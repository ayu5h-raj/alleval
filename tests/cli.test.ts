import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const project = join(repo, "tests/fixtures/project");
const edge = join(repo, "tests/fixtures/edge");
afterAll(() => {
  rmSync(join(project, ".alleval"), { recursive: true, force: true });
  rmSync(join(edge, ".alleval"), { recursive: true, force: true });
});

async function cli(args: string[], env?: Record<string, string>, root = project) {
  const p = Bun.spawn([process.execPath, "src/cli.ts", ...args, "--root", root], {
    cwd: repo,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, exitCode };
}

test("run support passes; the refund claim without a tool call is listed", async () => {
  const r = await cli(["run", "support"]);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toMatch(/^cites-order-id\s+1\.00\s+5\s+1\s+0$/m);
  expect(r.stdout).toMatch(/^refund-has-tool-call\s+0\.83\s+6\s+0\s+0$/m);
  expect(r.stdout).toContain("overall: 0.92  verdict: passed");
  expect(r.stdout).toContain("failing rows:\n  refund-claimed-no-call\n    refund-has-tool-call: score 0");
  expect(r.stdout).toMatch(/^run: \d{8}-\d{6}-[0-9a-z]{4}$/m);
});

test("run support fails when the agent is broken and the threshold is missed", async () => {
  const r = await cli(["run", "support", "--rows", "order-status"], { FIXTURE_BREAK: "1" });
  expect(r.exitCode).toBe(1);
  expect(r.stdout).toContain("overall: 0.50  verdict: failed");
  expect(r.stdout).toContain("  - overall 0.50 is below passThreshold 0.8");
  expect(r.stdout).toContain("  order-status\n    cites-order-id: score 0");
});

test("run judged: a judged rude row and a crashed target row are listed; verdict still passes", async () => {
  const r = await cli(["run", "judged"]);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toContain("overall: 0.70  verdict: passed");
  expect(r.stdout).toContain("  rude\n    helpful: ");
  expect(r.stdout).toContain("  crash\n    helpful: target error: agent crashed\n    short: target error: agent crashed");
  expect(r.stderr).toContain("[5/5] crash ERROR");
});

test("run nope exits 2 and lists the available experiments", async () => {
  const r = await cli(["run", "nope"]);
  expect(r.exitCode).toBe(2);
  expect(r.stderr).toContain('unknown experiment "nope". Available: judged, slow, support');
});

test("list prints each experiment with row and evaluator counts", async () => {
  const r = await cli(["list"]);
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toContain(`root: ${project}`);
  expect(r.stdout).toMatch(/^judged\s+5 rows\s+2 evaluators$/m);
  expect(r.stdout).toMatch(/^support\s+6 rows\s+2 evaluators$/m);
});

test("bad flags and numbers exit 2 with a readable message", async () => {
  const bogus = await cli(["run", "support", "--bogus"]);
  expect(bogus.exitCode).toBe(2);
  expect(bogus.stderr).toContain("Unknown option '--bogus'");
  const zero = await cli(["run", "support", "--concurrency", "0"]);
  expect(zero.exitCode).toBe(2);
  expect(zero.stderr).toContain('--concurrency must be a positive integer, got "0"');
});

test("list --json prints the root and per-experiment counts or errors", async () => {
  const r = await cli(["list", "--json"]);
  expect(r.exitCode).toBe(0);
  const out = JSON.parse(r.stdout);
  expect(out.root).toBe(project);
  expect(out.experiments).toContainEqual({ name: "support", rows: 6, evaluators: 2 });
  const broken = JSON.parse((await cli(["list", "--json"], undefined, join(repo, "tests/fixtures/broken"))).stdout);
  expect(broken.experiments).toContainEqual({ name: "missing-dataset", errors: ["missing-dataset.eval.ts: dataset not found: nope.jsonl"] });
});

test("--rows is repeatable and keeps ids with commas and a leading dash intact", async () => {
  const r = await cli(["run", "ids", "--rows", "a,b", "--rows=-dash"], undefined, edge);
  expect(r.exitCode).toBe(0);
  expect(r.stderr).toContain("[1/2] a,b ok\n[2/2] -dash ok");
  const id = r.stdout.match(/^run: (\S+)$/m)![1]!;
  expect(JSON.parse(readFileSync(join(edge, ".alleval/runs", `${id}.json`), "utf8")).partial).toBe(true);
});

test("an unhandled rejection in user code marks the run crashed with the error and exits 2", async () => {
  const runId = "20261209-000000-rjct";
  const report = join(edge, ".alleval/crash-report.md");
  const r = await cli(["run", "reject", "--run-id", runId, "--report", report], undefined, edge);
  expect(r.exitCode).toBe(2);
  expect(readFileSync(report, "utf8")).toContain("unhandled boom");
  expect(r.stderr).toContain("uncaught error: Error: unhandled boom");
  expect(JSON.parse(readFileSync(join(edge, ".alleval/runs", `${runId}.json`), "utf8"))).toMatchObject({ status: "crashed", error: "unhandled boom" });
});

test("baseline + --fail-on-regression: a broken row exits 1 with the row id in stdout and the report", async () => {
  const file = join(project, "evals/support.baseline.json");
  const report = join(project, ".alleval/report.md");
  try {
    expect((await cli(["run", "support"])).exitCode).toBe(0);
    const saved = await cli(["baseline", "support"]);
    expect(saved.exitCode).toBe(0);
    expect(saved.stdout).toContain("saved baseline");
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).rows)).toHaveLength(6);

    const r = await cli(["run", "support", "--fail-on-regression", "--report", report], { FIXTURE_BREAK: "1" });
    expect(r.exitCode).toBe(1);
    expect(r.stdout).toContain("verdict: passed"); // thresholds still pass
    expect(r.stdout).toMatch(/vs baseline \d{8}-\d{6}-\w{4}:/);
    expect(r.stdout).toContain("regressed: order-status");
    const md = readFileSync(report, "utf8");
    expect(md).toContain("## alleval: support - passed");
    expect(md).toContain("| overall | 0.82 | -0.10 |");
    expect(md).toContain("**Regressed vs baseline (1)**: `order-status`");
    expect(md).toContain("  - cites-order-id:");

    expect((await cli(["run", "support"], { FIXTURE_BREAK: "1" })).exitCode).toBe(0); // without the flag a regression does not fail
  } finally {
    rmSync(file, { force: true });
  }
});

test("baseline refuses a partial run and an unknown experiment, exit 2", async () => {
  const run = await cli(["run", "support", "--rows", "greeting"]);
  const id = run.stdout.match(/^run: (\S+)$/m)![1]!;
  const r = await cli(["baseline", "support", "--run-id", id]);
  expect(r.exitCode).toBe(2);
  expect(r.stderr).toContain("is partial");
  expect(existsSync(join(project, "evals/support.baseline.json"))).toBe(false);
  expect((await cli(["baseline", "nope"])).exitCode).toBe(2);
});

test("--fail-on-regression without a baseline prints the skip line, in stdout and the report", async () => {
  const report = join(project, ".alleval/skip.md");
  const r = await cli(["run", "support", "--fail-on-regression", "--report", report]);
  const line = "no baseline for support: regression gate skipped (save one with alleval baseline support)";
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toContain(line);
  expect(readFileSync(report, "utf8")).toContain(line);
});

test("a corrupt baseline exits 2 with a readable message", async () => {
  const file = join(project, "evals/support.baseline.json");
  try {
    writeFileSync(file, "{not json");
    const r = await cli(["run", "support"]);
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("evals/support.baseline.json is not valid JSON");
  } finally {
    rmSync(file, { force: true });
  }
});

test("--report escapes | and < in table cells and reasons", async () => {
  const report = join(edge, ".alleval/esc.md");
  await cli(["run", "esc", "--report", report], undefined, edge);
  const md = readFileSync(report, "utf8");
  expect(md).toContain("| a\\|b |");
  expect(md).toContain("a\\|b: x \\| y &lt;z>");
});
