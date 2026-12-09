// `alleval ui`: a read-only dashboard over .alleval/runs/*.json. Never imports user eval code.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { compare } from "../compare.ts";
import { discoverExperiments } from "../engine.ts";
import { listRunIds, readBaseline, readRun } from "../run.ts";
import type { Run } from "../types.ts";
import page from "./index.html";

const DEFAULT_PORT = 4317;

const meta = (r: Run) => ({
  id: r.id,
  experiment: r.experiment,
  status: r.status,
  startedAt: r.startedAt,
  finishedAt: r.finishedAt ?? null,
  verdict: r.summary?.verdict ?? null,
  overall: r.summary?.overall ?? null,
  evaluators: Object.fromEntries(Object.entries(r.summary?.evaluators ?? {}).map(([k, v]) => [k, v.mean])),
  git: r.git,
  partial: r.partial === true,
  rowsTotal: r.rowsTotal,
  rowsDone: r.rows.length,
});
export type RunMeta = ReturnType<typeof meta>;
export type ExperimentInfo = { name: string; hasEval: boolean; runs: number; latest: RunMeta | null; trend: number[]; regressed: number | null };

// Rows the latest finished run regressed vs the saved baseline; null without one (or with a corrupt one).
function regressed(root: string, name: string, latest: RunMeta | undefined) {
  if (latest?.status !== "finished") return null;
  try {
    const base = readBaseline(root, name), run = readRun(root, latest.id);
    return base && run ? compare(base, run).regressed.length : null;
  } catch {
    return null; // the baseline endpoint reports why
  }
}

// ponytail: re-reads every run file per request; add an mtime cache if run dirs grow to thousands.
const allRuns = (root: string) => listRunIds(root).flatMap((id) => readRun(root, id) ?? []).map(meta);
const evalNames = async (root: string) => (existsSync(join(root, "evals")) ? (await discoverExperiments(root)).map((e) => e.name) : []);

async function experiments(root: string) {
  const evals = await evalNames(root);
  const runs = allRuns(root);
  const names = [...new Set([...evals, ...runs.map((r) => r.experiment)])].sort();
  const list: ExperimentInfo[] = names.map((name) => {
    const rs = runs.filter((r) => r.experiment === name);
    const trend = rs.filter((r) => !r.partial && r.overall !== null).slice(0, 20).map((r) => r.overall!).reverse();
    return { name, hasEval: evals.includes(name), runs: rs.length, latest: rs[0] ?? null, trend, regressed: regressed(root, name, rs[0]) };
  });
  return { root, hasEvals: evals.length > 0, experiments: list };
}

const fail = (status: number, error: string) => Response.json({ error }, { status });
const json = (body: unknown) => Response.json(body, { headers: { "cache-control": "no-store" } });

export function startUi(root: string, port?: number) {
  // DNS-rebinding guard: a page on another origin that resolves to 127.0.0.1 still sends its own Host.
  const api =
    (fn: (req: Request & { params: Record<string, string> }) => Response | Promise<Response>) =>
    (req: Request & { params: Record<string, string> }) =>
      ["127.0.0.1", "localhost"].includes(new URL(req.url).hostname) ? fn(req) : fail(403, "forbidden host");
  const serve = (p: number) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: p,
      development: false,
      routes: {
        "/": page,
        "/api/experiments": api(async () => json(await experiments(root))),
        "/api/runs": api(async (req) => {
          const name = new URL(req.url).searchParams.get("experiment");
          const runs = allRuns(root).filter((r) => r.experiment === name);
          if (!runs.length && !(await evalNames(root)).includes(name!)) return fail(404, "unknown experiment");
          return json(runs);
        }),
        "/api/baseline": api(async (req) => {
          const name = new URL(req.url).searchParams.get("experiment") ?? "";
          if (!allRuns(root).some((r) => r.experiment === name) && !(await evalNames(root)).includes(name)) return fail(404, "unknown experiment");
          try {
            return json(readBaseline(root, name));
          } catch (e) {
            return fail(500, (e as Error).message); // corrupt baseline: show why instead of a bare 500
          }
        }),
        "/api/runs/:id": api((req) => {
          const run = readRun(root, req.params.id ?? ""); // validates the id format; never a raw path
          return run ? json(run) : fail(404, "run not found");
        }),
      },
      fetch: () => fail(404, "not found"),
    });
  if (port !== undefined) return serve(port);
  try {
    return serve(DEFAULT_PORT);
  } catch {
    return serve(0); // default port taken: any free one
  }
}
