import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { readRun } from "../src/run.ts";

const repo = resolve(import.meta.dir, "..");
const project = join(repo, "tests/fixtures/project");
const clean = () => rmSync(join(project, ".alleval"), { recursive: true, force: true });

// A temp copy of the edge fixture: these tests edit eval files and leave hanging runs behind.
const edge = mkdtempSync(join(tmpdir(), "alleval-mcp-"));
cpSync(join(repo, "tests/fixtures/edge"), edge, { recursive: true });

async function connect(root: string, waitMs: string): Promise<Client> {
  const c = new Client({ name: "test", version: "0" });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/cli.ts", "mcp", "--root", root],
      cwd: repo,
      env: { ...(process.env as Record<string, string>), ALLEVAL_MCP_WAIT_MS: waitMs },
    }),
  );
  return c;
}

let client: Client;
let edgeClient: Client;
beforeAll(async () => {
  clean();
  client = await connect("tests/fixtures/project", "1500");
  edgeClient = await connect(edge, "20000");
});
afterAll(async () => {
  await client.close();
  await edgeClient.close();
  clean();
  rmSync(edge, { recursive: true, force: true });
});

const callOn = async (c: Client, name: string, args: Record<string, unknown> = {}, opts?: object) => {
  const r = (await c.callTool({ name, arguments: args }, opts as never)) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError, text: r.content[0]!.text };
};
const call = (name: string, args: Record<string, unknown> = {}, opts?: object) => callOn(client, name, args, opts);

// pid of the edge project's run that is still "running" (waits for its run file to appear)
async function runningPid(): Promise<number> {
  const dir = join(edge, ".alleval/runs");
  for (let i = 0; i < 100; i++) {
    const ids = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
    const run = ids.map((id) => readRun(edge, id)).find((r) => r?.status === "running");
    if (run) return run.pid;
    await Bun.sleep(100);
  }
  throw new Error("no running run appeared");
}
async function exits(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(100);
  }
  return false;
}
const json = (r: { text: string }) => JSON.parse(r.text);

test("lists the six tools and serves the guide", async () => {
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual(["calibrate", "get_run", "guide", "list_experiments", "run_experiment", "set_baseline"]);
  expect((await call("guide")).text).toContain("defineExperiment");
});

test("list_experiments shows the root and experiments", async () => {
  const r = json(await call("list_experiments"));
  expect(r.root).toBe(project);
  expect(r.experiments.map((e: { name: string }) => e.name)).toEqual(expect.arrayContaining(["support", "judged"]));
});

test("calibrate returns agreement JSON and rejects unknown experiments", async () => {
  const r = json(await call("calibrate", { experiment: "judged" }));
  expect(r.evaluators[0]).toMatchObject({ evaluator: "helpful", agreed: 3, total: 4, issues: [{ index: 2 }] });
  expect((await client.callTool({ name: "calibrate", arguments: { experiment: "nope" } })).isError).toBe(true);
});

test("run_experiment finishes, reports progress, and get_run returns a row trace", async () => {
  const seen: number[] = [];
  const r = await call("run_experiment", { experiment: "support" }, { onprogress: (p: { progress: number }) => seen.push(p.progress), resetTimeoutOnProgress: true });
  const run = json(r);
  expect(run.status).toBe("finished");
  expect(run.verdict).toBe("passed");
  expect(run.evaluators["cites-order-id"]).toEqual({ mean: 1, n: 5, skipped: 1, errors: 0 });
  expect(run.failing_rows_total).toBe(1);
  expect(run.partial).toBeUndefined();
  expect(run.failing_rows.map((f: { id: string }) => f.id)).toContain("refund-claimed-no-call");
  expect(seen.length).toBeGreaterThan(0);

  const row = json(await call("get_run", { run_id: run.run_id, row_id: "order-status" })).row;
  expect(row.trace[0].name).toBe("lookup_order");
});

test("run_experiment rejects an unknown experiment", async () => {
  const r = await call("run_experiment", { experiment: "../x" });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("Available:");
});

test("slow run returns running, then get_run finishes", async () => {
  const r = json(await call("run_experiment", { experiment: "slow" }));
  expect(r.status).toBe("running");
  let run = json(await call("get_run", { run_id: r.run_id }));
  for (let i = 0; i < 40 && run.status === "running"; i++) {
    await Bun.sleep(250);
    run = json(await call("get_run", { run_id: r.run_id }));
  }
  expect(run.status).toBe("finished");
  expect(run.failing_rows[0].id).toBe("sleep");
});

test("list_experiments reflects an eval file edited after the first call", async () => {
  const before = json(await callOn(edgeClient, "list_experiments"));
  expect(before.experiments).toContainEqual({ name: "ids", rows: 3, evaluators: 1 });
  const file = join(edge, "evals/ids.eval.ts");
  writeFileSync(file, readFileSync(file, "utf8").replace(`[{ name: "any", check: () => true }]`, `[{ name: "any", check: () => true }, { name: "two", check: () => true }]`));
  const after = json(await callOn(edgeClient, "list_experiments"));
  expect(after.experiments).toContainEqual({ name: "ids", rows: 3, evaluators: 2 });
});

test("row_ids with a comma and a leading dash rerun exactly those rows, marked partial", async () => {
  const run = json(await callOn(edgeClient, "run_experiment", { experiment: "ids", row_ids: ["a,b", "-dash"] }));
  expect(run).toMatchObject({ status: "finished", verdict: "passed", partial: true, rows_total: 2 });
});

test("trials: compact results list flaky rows", async () => {
  const run = json(await callOn(edgeClient, "run_experiment", { experiment: "flaky", trials: 2 }));
  expect(run).toMatchObject({ status: "finished", verdict: "passed", flaky: ["a,b"], failing_rows: [{ id: "a,b", flaky: true }] });
});

test("a crashed run reports its error and the stderr tail", async () => {
  const run = json(await callOn(edgeClient, "run_experiment", { experiment: "reject" }));
  expect(run).toMatchObject({ status: "crashed", error: "unhandled boom" });
  expect(run.stderr).toContain("uncaught error: Error: unhandled boom");
  expect(json(await callOn(edgeClient, "get_run", { run_id: run.run_id })).error).toBe("unhandled boom");
});

test("cancelling run_experiment kills the run child", async () => {
  const ac = new AbortController();
  const pending = callOn(edgeClient, "run_experiment", { experiment: "hang" }, { signal: ac.signal }).catch(() => "cancelled");
  const pid = await runningPid();
  ac.abort();
  expect(await pending).toBe("cancelled");
  expect(await exits(pid)).toBe(true);
});

test("SIGTERM to the MCP server kills runs still in flight", async () => {
  // (a clean stdin close was already safe: Bun reaps children on a normal exit; a default SIGTERM death orphaned them)
  const c = await connect(edge, "20000");
  void callOn(c, "run_experiment", { experiment: "hang" }).catch(() => {});
  const pid = await runningPid();
  process.kill((c.transport as StdioClientTransport).pid!, "SIGTERM");
  expect(await exits(pid)).toBe(true);
  await c.close();
});

test("set_baseline saves, refuses partial runs, and later runs carry baseline_diff", async () => {
  const file = join(project, "evals/support.baseline.json");
  try {
    const full = json(await call("run_experiment", { experiment: "support" }));
    expect(full.baseline_diff).toBeUndefined();
    const partial = json(await call("run_experiment", { experiment: "support", row_ids: ["greeting"] }));
    const refused = await call("set_baseline", { experiment: "support", run_id: partial.run_id });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("partial");
    expect(json(await call("set_baseline", { experiment: "support", run_id: full.run_id })).run_id).toBe(full.run_id);
    const again = json(await call("run_experiment", { experiment: "support" }));
    expect(again.baseline_diff).toMatchObject({ baseline_run_id: full.run_id, regressed: [], fixed: [], new: [], removed: [] });
    expect(json(await call("get_run", { run_id: partial.run_id })).baseline_diff.removed).toEqual([]);
  } finally {
    rmSync(file, { force: true });
  }
});
