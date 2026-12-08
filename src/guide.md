# alleval authoring guide

alleval runs the user's AI agent over a dataset of inputs, scores each output with code checks and LLM judges, and gives a pass/fail verdict with per-row reasons. You (the coding agent) write the evals; alleval executes them.

## The loop

1. Understand the agent: find its real entry point, its tools, its side effects, what "correct" means for it.
2. Write `evals/<name>.eval.ts` and its JSONL dataset first, then call `list_experiments` to confirm they load (load errors name the file and line).
3. `run_experiment({experiment})`. If it returns `status: "running"`, poll `get_run({run_id})` until finished.
4. Read the verdict, failing rows and reasons. `get_run({experiment, row_id})` gives one row's full output and trace.
5. Decide per failure: agent bug -> fix the agent. Eval bug (wrong check, vague rubric, bad row) -> fix the eval. Never weaken an eval just to pass.
6. Re-run (`row_ids: [...]` for a quick check, then the full set; a subset run is marked `partial`). Repeat until passed.

## Layout

- `<root>/evals/<name>.eval.ts`: default-exports `defineExperiment({...})`. `<name>` (file stem) is the experiment name used by every tool.
- Dataset: JSONL, path in `dataset` is relative to the eval file (e.g. `evals/<name>.jsonl`).
- Root = `--root` flag, else `ALLEVAL_ROOT`, else cwd. `list_experiments` shows the resolved root and any load errors.
- Runs are written to `<root>/.alleval/runs/<id>.json`; `.alleval/` ignores itself. Do not edit run files.
- `import { defineExperiment } from "alleval"` works at runtime without installing anything. Run `bun add -d alleval` only for editor types.

## Schema (validated on load; errors name the file and line)

```ts
defineExperiment({
  dataset: string,          // required, relative to the eval file
  target: (input, ctx) => string | { output: string; trace?: TraceEvent[] },  // may be async
  evaluators: Evaluator[],  // required, non-empty, unique names
  passThreshold: number,    // required, 0..1: weighted overall below this fails the run
  concurrency?: number,     // positive int, rows in flight, default 1
  timeoutMs?: number,       // positive int, per row, default 120_000
})
// ctx = { id, metadata, signal }  (signal aborts on timeout). The target never sees expected_output.
// TraceEvent = { type: "tool_call", name, input?, output?, error?, ms? } | { type: "message", role, text }
// Evaluator: exactly one of check or judge.
{ name: string, weight?: number /* > 0, default 1 */, minimumScore?: number /* 0..1 */,
  check: (args: CheckArgs) => CheckResult | Promise<CheckResult> }
{ name: string, weight?, minimumScore?, judge: string /* rubric */, model?: string }
CheckArgs = { input, output: string, expected_output?, metadata?, trace: TraceEvent[] }
CheckResult = boolean | number | { score: number; reason?: string } | null
```

- `true`/`false` -> 1/0. Numbers must be in [0,1]; anything else scores 0 with a reason. `null` = not applicable: the row is skipped and excluded from that evaluator's mean.
- A check that throws scores 0 (reason `check threw: ...`); it does not crash the run. Judge verdicts: pass = 1, fail = 0, skip = null (same as a check's null). A refusal is a skip.
- Target throws, times out, or returns a non-string `output` -> row error; every evaluator scores 0 for that row, judges are not called.

Row (one JSON object per line, blank lines ignored):
`{ "id": string (unique, non-empty), "input": any JSON (required), "expected_output"?: any, "metadata"?: object, "description"?: string }`

**Verdict** (evaluated in this order):
- `error`: any row could not be scored by an evaluator (e.g. judge API failure), or any evaluator scored zero rows (all skipped; on a `partial` subset run this only adds a reason and does not change the verdict).
- `failed`: any evaluator mean < its `minimumScore`, or overall < `passThreshold`. Overall = sum(mean x weight) / sum(weight).
- `passed`: otherwise.

## Worked example

`evals/support.eval.ts`:
```ts
import { defineExperiment, type TraceEvent } from "alleval";
import { handleMessage } from "../src/agent"; // the agent's real entry point

export default defineExperiment({
  dataset: "support.jsonl",
  target: async (input, { signal }) => {
    const trace: TraceEvent[] = [];
    const reply = await handleMessage(String(input), {
      signal,
      onToolCall: (name, args, result) => trace.push({ type: "tool_call", name, input: args, output: result }),
    });
    return { output: reply, trace };
  },
  passThreshold: 0.85,
  evaluators: [
    {
      name: "cites-order-id",
      check: ({ input, output }) => {
        const id = String(input).match(/\b\d{4}\b/)?.[0];
        return id ? output.includes(id) : null; // no order id asked about: skip
      },
    },
    {
      name: "refund-claim-backed-by-tool",
      minimumScore: 1,
      judge: `Fail if the output tells the user a refund was issued or completed but the trace has no successful "refund" tool call for that order.
Pass if every refund the output claims has a matching successful "refund" tool call.
Skip if the output does not claim that any refund happened.`,
    },
  ],
});
```

`evals/support.jsonl`:
```jsonl
{"id":"order-status","input":"Where is my order 1234?","expected_output":"says order 1234 has shipped","description":"happy path"}
{"id":"refund-damaged","input":"Refund order 2468, it arrived broken","metadata":{"source":"bug #112"}}
{"id":"greeting-no-order","input":"hello"}
```

## The target adapter

- Call the same function production uses (handler, `run()`, graph invoke). Do not reimplement or paraphrase the agent's logic in the eval.
- Return `{ output, trace }`. Record every tool call (name, input, output or error) via the agent's callback/hook, framework events, or by wrapping its tool functions. Judges and trace checks are only as good as the trace.
- `output` must be a string: `JSON.stringify` structured replies.
- Forward `ctx.signal` into the agent/HTTP calls so timeouts actually stop work.
- Set `concurrency > 1` only if the agent is safe to run in parallel (no shared state, rate limits allow it).

Agent in another language (no built-in command target; spawn it from a function target):
```ts
target: async (input, { metadata, signal }) => {
  const p = Bun.spawn(["python", "agent_cli.py"], { stdin: new Blob([JSON.stringify({ input, metadata })]), stdout: "pipe", stderr: "pipe", signal });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`agent exited ${code}: ${err.slice(-2000)}`);
  return JSON.parse(out); // the script prints {"output": "...", "trace": [...]}
},
```
Write the small `agent_cli.py` wrapper if none exists: read JSON from stdin, call the agent, print that JSON.

## Writing good evaluators

- Choosing: a check when the property is observable in the output or trace (string/regex, JSON parse, tool called with the right args, no forbidden tool, latency); a judge for fuzzy qualities (tone, correctness of free text, policy).
- One failure mode per judge. Split "accurate, polite and concise" into separate evaluators.
- Rubric = narrow pass/fail rule: say exactly what fails, what passes, and when to skip (case does not apply). Name concrete evidence ("a tool call named refund in the trace"), not vibes ("good quality").
- Judges see the rubric plus input, expected_output, metadata, trace (capped at 50k chars) and output, each in its own delimited section. Not `description`. Put per-row facts the judge needs in `expected_output` or `metadata`.
- Use `minimumScore` for must-never-happen rules (e.g. `1` for false action claims); `weight` for relative importance in the overall.
- Judge model: default `claude-opus-5-5`. Override per evaluator with `model: "claude-sonnet-5-5"` or `"claude-haiku-5-5"` (cheaper, fine for narrow rubrics).
- Judges need `ANTHROPIC_API_KEY` (or an `ant auth login` profile) in the environment alleval runs in. A preflight runs before any row; a preflight error is a credentials/model-id problem: fix the environment or the `model` string, not the eval.

## Deriving rows

- Sources: the agent's code paths (each tool, branch, refusal rule, error handler), existing tests and fixtures, logs and transcripts, bug reports and issues.
- Cover happy paths, edge cases (empty, ambiguous, malformed, multi-step, out-of-scope, adversarial), and every known past failure (note the source in `metadata`). Use short, stable, descriptive ids.
- `expected_output` is for evaluators only; never pass it, or hints from it, into the target.
- Keep PII and secrets out of committed datasets: anonymize names, emails, phone numbers, account ids, tokens.

## Safety

The target runs the real agent once per row, every run. Before the first run, point every side-effecting tool (email, payments, refunds, writes, deploys, external APIs) at fakes, test accounts, sandboxes or a dry-run flag, via the agent's config or env. Never run evals against production systems or real customer accounts. If you cannot make a side effect safe, stop and ask the user.

## Reading results

- `verdict` + `reasons` say why the run failed. `error` means fix the setup (credentials, judge errors, an evaluator that skipped every row), not the agent.
- `get_run` returns per evaluator `mean`, `n` (scored), `skipped`, `errors`. A low mean points at one failure mode. `partial: true` marks a subset run; a crashed run includes `error` (and `run_experiment` adds the run's `stderr` tail).
- Failing rows (capped at 20): each score's `reason` (judge reasoning or check reason) and the row `error` if the target failed. Open the row with `get_run({experiment, row_id})` to see full output and trace before deciding agent bug vs eval bug.

## Baselines and CI

- Once a full run is good, `set_baseline({experiment})` (CLI `bunx alleval baseline <name>`) saves `evals/<name>.baseline.json` (scores only; tell the user to commit it). Re-save it only when a lower score is intended.
- Later `run_experiment` / `get_run` results include `baseline_diff`: evaluator deltas and `regressed` (passed in the baseline, failing now), `fixed`, `new`, `removed` row ids (rows are compared only on evaluators present in both; added or removed evaluators are listed, not counted as regressions; deltas are null on `partial` runs). Fix regressions first.
- CLI (same engine; use in CI): `bunx alleval run <name> [--fail-on-regression] [--report report.md]`; `--rows` is repeatable (`--rows=a --rows=b`), no commas. Exit 0 = passed, 1 = failed (or regressed with `--fail-on-regression`), 2 = could not run. To browse results, tell the user to run `bunx alleval ui`.
