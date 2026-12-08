# alleval

Evals for AI agents, written by your coding agent. alleval is an MCP server plus a CLI: Claude Code (or any MCP client) reads your agent, writes `evals/<name>.eval.ts` and a JSONL dataset, and alleval runs the agent over every row, scores outputs with code checks and LLM judges, and returns a pass/fail verdict with per-row reasons. Runs are saved under `.alleval/runs/`.

## Quickstart (Claude Code)

```sh
export ANTHROPIC_API_KEY=...   # used by LLM judges
claude mcp add alleval -- bun /abs/path/to/alleval/src/cli.ts mcp
# once published: claude mcp add alleval -- bunx alleval mcp
```

Then in your project: "Set up evals for this agent using alleval, run them, and fix what fails."
The MCP server hands the agent its authoring guide ([src/guide.md](src/guide.md)).

## CLI

```
alleval run <experiment> [--rows a,b] [--run-id ID] [--concurrency N] [--judge-concurrency N]
alleval list
alleval mcp
alleval ui [--port N]
```

`alleval ui` serves a read-only dashboard over the saved runs at http://127.0.0.1:4317 (or a free port if taken): experiments with score trends, runs with per-evaluator means, and each run's rows, judge reasons, traces and regressions vs the previous full run. It never runs evals itself.

![alleval dashboard: a failed run with evaluator means, regressions vs the previous run, and per-row scores](docs/dashboard.png)

Common option: `--root DIR` (default `$ALLEVAL_ROOT` or cwd).

Exit codes for `run`: `0` passed, `1` failed (below threshold), `2` error (bad eval file, judge API failure, evaluator with no scored rows).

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

## Development

```sh
bun install
bun test        # uses a fake Anthropic server
bun run typecheck
ALLEVAL_LIVE=1 bun test tests/live.test.ts   # one real judge call, run this file alone
```
