# alleval

Evals for AI agents, written by your coding agent. alleval is an MCP server plus a CLI: Claude Code (or any MCP client) reads your agent, writes `evals/<name>.eval.ts` and a JSONL dataset, and alleval runs the agent over every row, scores outputs with code checks and LLM judges, and returns a pass/fail verdict with per-row reasons. Runs are saved under `.alleval/runs/`.

## Quickstart (Claude Code)

```sh
export ANTHROPIC_API_KEY=...   # used by LLM judges
claude mcp add alleval -- bun /abs/path/to/alleval/src/cli.ts mcp
# once published: claude mcp add alleval -- bunx alleval mcp
```

Then in your project: "Set up evals for this agent using alleval, run them, and fix what fails."
The MCP server hands the agent its authoring guide ([src/guide.md](src/guide.md)). Tools: `guide`, `list_experiments`, `run_experiment` (returns early with a `run_id` on long runs), `get_run`, `set_baseline`, `calibrate`.

## CLI

```
alleval run <experiment> [--rows=ID ...] [--run-id ID] [--concurrency N] [--judge-concurrency N] [--trials N] [--fail-on-regression] [--report report.md]
alleval baseline <experiment> [--run-id ID]
alleval calibrate <experiment> [--json]   # judge agreement vs the judge's labeled `examples`
alleval import <experiment> <file.jsonl>   # append rows (input required; a run-file row's output is kept as metadata.source_output)
alleval list
alleval mcp
alleval ui [--port N]
```

`alleval ui` serves a read-only dashboard over the saved runs at http://127.0.0.1:4317 (or a free port if taken): a summary of every experiment's latest verdict, score trends per experiment, runs with per-evaluator means, and each run's rows, judge reasons, traces, trials and regressions vs the baseline (or the previous full run when there is none). It never runs evals itself.

![alleval dashboard: a failed run with evaluator means, regressions vs the previous run, and per-row scores](docs/dashboard.png)

`alleval baseline <experiment>` saves the latest finished full run's scores as `evals/<experiment>.baseline.json` (commit it; the MCP tool is `set_baseline`). While a baseline exists, `run` prints a "vs baseline" section (evaluator deltas, regressed / fixed / new / removed rows), `--fail-on-regression` exits 1 when a row that passed in the baseline now fails, `--report` writes a GitHub-flavored Markdown summary, and the UI compares against the baseline instead of the previous run.

`--trials N` (or `trials: N` in the experiment; MCP `run_experiment` takes `trials`) runs each row N times to catch noisy judges and nondeterministic agents: row scores are means over the trials, and rows whose trials disagree on pass/fail are reported as flaky (run output, `--report`, MCP results and the UI). Cost multiplies by N.

Common option: `--root DIR` (default `$ALLEVAL_ROOT` or cwd).

Exit codes for `run`: `0` passed, `1` failed (below threshold, or a regression with `--fail-on-regression`), `2` error (bad eval file, judge API failure, evaluator with no scored rows).

## Minimal eval

`evals/hello.eval.ts`
```ts
import { defineExperiment } from "alleval";
import { reply } from "../src/bot";

export default defineExperiment({
  dataset: "hello.jsonl",
  target: async (input) => ({ output: await reply(String(input)), trace: [] }),
  passThreshold: 0.9,
  evaluators: [
    { name: "polite", judge: "Pass if the output greets the user politely." },
    { name: "short", check: ({ output }) => output.length < 200 },
  ],
});
```

`evals/hello.jsonl`
```jsonl
{"id":"hi","input":"hello"}
```

Full schema, trace checks and worked examples: [src/guide.md](src/guide.md).

## Models

Judges default to `claude-opus-5-5` and `mcpTarget` to `claude-sonnet-5-5` (Anthropic, `ANTHROPIC_API_KEY`). Any `model` written as `openai:<model>` goes to an OpenAI-compatible Chat Completions API instead: `OPENAI_BASE_URL` (default `https://api.openai.com/v1`, one per process) and `OPENAI_API_KEY` (optional for local servers). `ALLEVAL_JUDGE_MODEL` overrides the default judge model; a judge's own `model` still wins.

```sh
ALLEVAL_JUDGE_MODEL=openai:gpt-5-mini OPENAI_API_KEY=... alleval run support                    # OpenAI
OPENAI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai OPENAI_API_KEY=$GEMINI_API_KEY \
  ALLEVAL_JUDGE_MODEL=openai:gemini-3.5-flash-lite alleval run support                             # Gemini
OPENAI_BASE_URL=http://localhost:11434/v1 ALLEVAL_JUDGE_MODEL=openai:qwen3 alleval run support     # Ollama (vLLM, LM Studio, OpenRouter, Groq: their /v1 URL)
```

## Evaluating an MCP server

`mcpTarget` turns any MCP server into a target: per row it starts a fresh connection (a fresh process for stdio servers, so their state never leaks between rows; an HTTP server keeps its own state), lists the tools, lets Claude call them until it answers (all tool calls of a turn run together; tool errors reach the model as `is_error`), and returns the final text plus a trace of every tool call and assistant message. It is an ordinary function target, so checks, judges, baselines and CI work unchanged.

```ts
import { defineExperiment, mcpTarget } from "alleval";

export default defineExperiment({
  dataset: "orders.jsonl", // input: the user message (non-strings are JSON.stringify'd)
  target: mcpTarget({
    server: { command: "bun", args: ["./server.ts"] }, // or { url: "https://host/mcp", headers? }
    model: "claude-sonnet-5-5", // default
    system: "You are an order support agent.",
    maxTurns: 10, // default; exceeding it fails the row
  }),
  passThreshold: 0.8,
  evaluators: [{ name: "called-get-order", check: ({ trace }) => trace.some((e) => e.type === "tool_call" && e.name === "get_order") }],
});
```

stdio servers are spawned in the directory alleval runs in (the project root), so relative `command`/`args` paths resolve against it unless you pass `cwd`; `env` is merged over `process.env`. Needs `ANTHROPIC_API_KEY` (or `ant auth login`), like judges.

## Use in CI

```yaml
- uses: actions/checkout@v7
- run: bun install --frozen-lockfile   # your project's own deps
- uses: ayu5h-raj/alleval@main
  with:
    experiments: support               # space-separated; root defaults to "."
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}   # only if you use judges
```

Each experiment's Markdown report lands in the job summary. Commit `evals/<name>.baseline.json` (`alleval baseline <name>`) and the job also fails on any row that passed in the baseline and fails now. Exit 1 = failed or regressed, 2 = could not run.

## Development

```sh
bun install
bun test        # uses a fake Anthropic server
bun run typecheck
ALLEVAL_LIVE=1 bun test tests/live.test.ts   # one real judge call, run this file alone
```

Design notes and reviews: [docs/](docs/). Contributor and agent conventions: [AGENTS.md](AGENTS.md).
