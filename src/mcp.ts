import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import { discoverExperiments } from "./engine.ts";
import { compare } from "./compare.ts";
import { latestRun, newRunId, readBaseline, readRun, saveBaseline } from "./run.ts";
import type { Run } from "./types.ts";

const text = (v: unknown) => ({ content: [{ type: "text" as const, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }] });
const err = (message: string) => ({ ...text(message), isError: true as const });
const clip = (s: string | null, n = 2000) => (s && s.length > n ? `${s.slice(0, n)}... [truncated]` : s);

function progress(run: Run | null) {
  return { rows_done: run?.rows.length ?? 0, rows_total: run?.rowsTotal ?? 0 };
}

function compact(run: Run, root: string) {
  const base = run.summary && readBaseline(root, run.experiment);
  const failing = run.rows.flatMap((r) => {
    const bad = Object.entries(r.scores).filter(([, s]) => s.error || (s.score !== null && s.score < 1));
    if (!bad.length && r.error === undefined) return [];
    return [{
      id: r.id,
      error: r.error,
      flaky: r.flaky,
      scores: Object.fromEntries(bad.map(([n, s]) => [n, { score: s.score, reason: s.reason }])),
      output: clip(r.output),
    }];
  });
  const s = run.summary;
  return {
    run_id: run.id,
    experiment: run.experiment,
    status: run.status,
    verdict: s?.verdict,
    overall: s?.overall,
    partial: run.partial,
    error: run.error,
    reasons: s?.reasons,
    flaky: s?.flaky,
    evaluators: s?.evaluators,
    ...progress(run),
    baseline_diff: base ? compare(base, run) : undefined,
    failing_rows: failing.slice(0, 20),
    failing_rows_total: failing.length,
  };
}

export async function main(root: string): Promise<void> {
  console.log = console.error; // stdout is the protocol stream
  const cli = join(import.meta.dir, "cli.ts");
  const guide = () => Bun.file(join(import.meta.dir, "guide.md")).text();
  const waitMs = Number(process.env.ALLEVAL_MCP_WAIT_MS) || 45_000;
  // All user code runs in a CLI child, never in this long-lived process. Children are killed on shutdown.
  const children = new Set<Bun.Subprocess<"ignore", "pipe", "pipe">>();
  const spawn = (args: string[], signal: AbortSignal) => {
    const child = Bun.spawn([process.execPath, cli, ...args, "--root", root], { cwd: root, stdout: "pipe", stderr: "pipe" });
    children.add(child);
    void child.exited.then(() => children.delete(child));
    signal.addEventListener("abort", () => child.kill());
    return { child, stdout: new Response(child.stdout).text(), stderr: new Response(child.stderr).text() };
  };

  const build = () => {
    const server = new McpServer(
      { name: "alleval", version: "0.0.1" },
      {
        capabilities: { tools: {} },
        instructions:
          `alleval runs evals (dataset rows, a target function, check and judge evaluators) for AI agents and returns scored results. ` +
          `Call the guide tool first when setting up or writing evals. Then loop: run_experiment, read the failing rows, get_run for details, fix the agent or the eval, repeat. ` +
          `Experiments are evals/*.eval.ts under the project root, currently ${root} (list_experiments shows it).`,
      },
    );

    server.registerTool("guide", { description: "Read this first when creating or editing evals: how to write an eval file, datasets, checks, judges." }, async () => text(await guide()));

    server.registerTool(
      "list_experiments",
      { description: "List the experiments under the project root with row and evaluator counts, or load errors. Use to find valid experiment names." },
      async (ctx) => {
        const { child, stdout, stderr } = spawn(["list", "--json"], ctx.mcpReq.signal);
        const code = await child.exited;
        return code === 0 ? text((await stdout).trim()) : err((await stderr).trim() || `alleval list exited with code ${code}`);
      },
    );

    server.registerTool(
      "calibrate",
      {
        description: "Run each judge evaluator over its labeled `examples` and return agreement and the disagreeing/skipped/errored examples with judge reasons. Revise the rubric, do not auto-tune.",
        inputSchema: z.object({ experiment: z.string() }),
      },
      async ({ experiment }, ctx) => {
        const names = (await discoverExperiments(root).catch(() => [])).map((e) => e.name);
        if (!names.includes(experiment)) return err(`unknown experiment "${experiment}". Available: ${names.join(", ") || "(none)"}`);
        const { child, stdout, stderr } = spawn(["calibrate", experiment, "--json"], ctx.mcpReq.signal);
        const code = await child.exited;
        return code === 0 ? text((await stdout).trim()) : err((await stderr).trim() || `alleval calibrate exited with code ${code}`);
      },
    );

    server.registerTool(
      "run_experiment",
      {
        description:
          "Run one experiment and return its scored summary. Waits up to ~45s; if still running it returns status \"running\" and a run_id to poll with get_run. Use row_ids to rerun only some rows; trials (N runs per row, mean scores) to find flaky rows.",
        inputSchema: z.object({ experiment: z.string(), row_ids: z.array(z.string()).min(1).optional(), trials: z.number().int().positive().optional() }),
      },
      async ({ experiment, row_ids, trials }, ctx) => {
        const names = (await discoverExperiments(root).catch(() => [])).map((e) => e.name);
        if (!names.includes(experiment)) return err(`unknown experiment "${experiment}". Available: ${names.join(", ") || "(none)"}`);
        const id = newRunId();
        // --rows=<id>: an id starting with "-" must not parse as a flag
        const { child, stderr } = spawn(["run", experiment, "--run-id", id, ...(row_ids ?? []).map((r) => `--rows=${r}`), ...(trials ? ["--trials", String(trials)] : [])], ctx.mcpReq.signal);
        const token = ctx.mcpReq._meta?.progressToken;
        const deadline = Date.now() + waitMs;
        let exited = false;
        void child.exited.then(() => (exited = true));
        let last = -1;
        while (!exited && Date.now() < deadline && !ctx.mcpReq.signal.aborted) {
          await Promise.race([child.exited, Bun.sleep(1000)]);
          const p = progress(readRun(root, id));
          if (token !== undefined && p.rows_done !== last) {
            last = p.rows_done;
            await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: token, progress: p.rows_done, total: p.rows_total } });
          }
        }
        const run = readRun(root, id);
        if (!exited) return text({ run_id: id, status: "running", ...progress(run), hint: `still running; call get_run with run_id "${id}"` });
        await child.exited;
        if (!run) return err((await stderr).trim() || `alleval run exited with code ${child.exitCode}`);
        if (run.status === "finished") return text(compact(run, root));
        return text({ ...compact(run, root), stderr: (await stderr).trim().slice(-2000) });
      },
    );

    server.registerTool(
      "get_run",
      {
        description:
          "Get a run's result: failing rows and reasons (compact), or with row_id the full row (output, trace, scores). Use after run_experiment returns \"running\", or to inspect a failure. Defaults to the latest run.",
        inputSchema: z.object({ run_id: z.string().optional(), experiment: z.string().optional(), row_id: z.string().optional() }),
      },
      async ({ run_id, experiment, row_id }) => {
        const run = run_id ? readRun(root, run_id) : latestRun(root, experiment);
        if (!run) return err(run_id ? `no run "${run_id}"` : `no runs found${experiment ? ` for "${experiment}"` : ""}`);
        if (row_id === undefined) return text(compact(run, root));
        const row = run.rows.find((r) => r.id === row_id);
        return row ? text({ run_id: run.id, row }) : err(`no row "${row_id}" in run ${run.id} (rows: ${run.rows.map((r) => r.id).join(", ")})`);
      },
    );

    server.registerTool(
      "set_baseline",
      {
        description:
          "Save a finished full run (default: the latest) as the experiment's baseline, evals/<experiment>.baseline.json (scores only; commit it). Later runs report baseline_diff: evaluator deltas and regressed/fixed/new/removed row ids. Refuses partial, unfinished or error-verdict runs.",
        inputSchema: z.object({ experiment: z.string(), run_id: z.string().optional() }),
      },
      async ({ experiment, run_id }) => {
        const names = (await discoverExperiments(root).catch(() => [])).map((e) => e.name);
        if (!names.includes(experiment)) return err(`unknown experiment "${experiment}". Available: ${names.join(", ") || "(none)"}`);
        const r = saveBaseline(root, experiment, run_id);
        return r.ok ? text({ saved: r.file, run_id: r.baseline.runId, overall: r.baseline.summary.overall, rows: Object.keys(r.baseline.rows).length }) : err(r.error);
      },
    );
    return server;
  };

  serveStdio(build);
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve); // client closed
    process.once("SIGTERM", resolve);
    process.once("SIGINT", resolve);
  });
  for (const c of children) c.kill();
}
