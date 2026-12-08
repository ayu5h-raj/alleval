# alleval - implementation plan

Researched 2026-12-09. Anything marked "(inferred)" was not read on a source page.

**Amended by `docs/PLAN_REVIEW.md`: every item there is accepted. Where the two disagree, the review wins** (notably: judge `error` outcome exits 2, `alleval` virtual module via `Bun.plugin`, `--root`/`ALLEVAL_ROOT`/cwd root with `evals/*.eval.ts`, `run_experiment` returns after ~45s, no refusal fallbacks, `{command}` target cut from Phase 1, target concurrency default 1, judge concurrency default 8).

## 0. Headline finding (read this first)

Agnost Evals is **not** an "evaluate an MCP server" product. It evaluates **AI agents** (chat, voice, copilots): LLM judges and code checks score production conversations (online) and dataset runs of the customer's own agent (offline), with a CI gate and auto-generated fix PRs. MCP appears in two other roles:

1. **Control plane** - Agnost exposes itself as a hosted MCP server (`https://mcp.agnost.ai/mcp`) so Claude Code / Codex / Cursor can set up evaluators, datasets and experiments and review results from chat. This is the primary onboarding path on the /evals page.
2. **Observability target** - separate SDKs instrument a customer's MCP server to log tool calls. That is analytics, not evals.

So "the MCP" core for us is role 1: **an eval engine that coding agents drive over MCP**. Evaluating an MCP server becomes one optional target type (Phase 3), not the product core. If the intent was a pure MCP-server eval tool (mcp-evals / MCPJam style), swap Phase 3 ahead of Phase 2 - the engine is the same.

## 1. What Agnost Evals does

Tagline: "the self-maintaining evals platform" - finds where an agent fails in production, writes the evals that catch those failures, keeps them current; users review.

**What gets evaluated:** whole agent conversations / final answers plus their traces. Not MCP servers.

**Online evals (production traffic)**
- Describe a rule in one sentence; Agnost drafts an LLM judge with pass / fail / skip conditions, previews it on the last 24h, then grades every new (sampled) conversation.
- Two evaluator kinds: LLM judge (model + instructions, template vars `{{input}} {{output}} {{trace}} {{metadata}} {{expected_output}}`) and deterministic Python check `evaluate(input, expected_output, metadata, agent_output)` run in an isolated runner. Output formats: pass/fail, score + threshold, label.
- Sampling: deterministic sample rate + daily limit; a conversation is judged after going quiet (5 min; 15 min for "patterns"); re-scored if it continues.
- Results: daily pass rate, failures grouped by reason, judge reasoning per verdict, full trace, Slack/email/webhook alerts on pass-rate drop.

**Offline evals (pre-ship)**
- Failing conversations become a golden dataset. Row = `description, input, expected_output, metadata`.
- Experiment = one dataset + evaluators, each with `weight` and optional `minimum_score`, plus a run-level `pass_threshold`. Run fails if any evaluator is below its minimum or the weighted overall is below the threshold.
- The customer writes one **adapter** (row input -> agent's final answer + trace). The `agnost-evals` package (npm + PyPI) runs it locally or in CI, reports answers to the backend, which scores them. Expected outputs are never given to the agent. Rows run sequentially, 120s timeout, exit codes 0/1/2.
- Runs are compared against a saved baseline on pass rate, cost and latency; models / prompts / harnesses side by side.
- CI: a GitHub Action (`AgnostAI/skills/actions/eval`) runs the experiment script on every PR and fails below the pass bar (uses the score's lower bound; inconclusive fails).
- Runs start from the SDK, the CLI (really `npx tsx experiment.ts --experiment-id ...`), or MCP.

**Test case and evaluator generation**
- From production failures (primary).
- Guided setup: user types plain-word "checks" (max 10); one model call writes near-miss example exchanges (two per check); user marks each Fine / Flag; one evaluator is built per check.
- The coding agent drafts dataset rows from logs, fixtures or real code flows, following the `agnost-eval-setup` skill served as an MCP resource.
- Sibling OSS tool `create-evals` (MIT): simulated users with personas run against the real agent, failures are grouped, user confirms yes/no, each bug becomes a TS test in `evals/`.

**Self-maintaining loop:** new failures are added to the dataset, the judge is re-checked against reviewer labels (agreement rate shown), experiments rerun. "Auto Improve" reads the linked GitHub repo and opens a fix PR (max 10/day, never merges). How judge tuning works internally is not documented (inferred: prompt revision against labeled examples).

**MCP server:** hosted, OAuth 2.1 + dynamic client registration. Tools include `list_projects`, pattern CRUD, `get_conversation_messages`, `draft_evaluator`, `improve_evaluator`, `test_evaluator`, `list_evaluation_models`, `create_experiment_setup`, `update_experiment_setup`, `generate_setup_examples`, plus dataset / run / regrade operations. Stated limit: it "cannot read local files or run your agent" - the coding client runs the adapter and reports outputs back.

**UI:** evaluator editor with preview counts, pass-rate chart, failure-reason groups, failed-conversation list with judge reasoning, experiment run comparison vs baseline, "Run on every PR" toggle, suggested-fix PRs.

**Ingestion:** OpenTelemetry, Python/TS SDKs, 40+ framework integrations, imports from Langfuse and Braintrust.

**Pricing:** Free $0 (100k events, 3 patterns, 10k eval runs/mo, 30d history); Pro $499/mo (5M events, 25 patterns, 500k eval runs, 90d); Enterprise custom (VPC, SSO, audit logs, fine-tuning). Judge models included on every plan; BYO key optional. An "eval run" = one evaluator scoring one row.

**Public code:** github.com/AgnostAI has `skills` (setup skills + the CI action), `create-evals`, `agnost-go`, `personal-eval`. The platform itself is closed.

**Comparables - table stakes vs differentiating**

| Capability | mcp-evals | MCPJam | Promptfoo | Braintrust | Agnost |
|---|---|---|---|---|---|
| Dataset / cases in files or UI | yes | yes | yes | yes | yes |
| Deterministic checks | no | yes | yes | yes | yes |
| LLM judge | yes (5 fixed dims) | optional | yes | yes | yes |
| CI gate | PR comment | JUnit/JSON | yes | yes, vs baseline | yes, vs baseline |
| Baseline comparison | no | no | yes | yes | yes |
| Online scoring of prod traffic | no | no | no | yes | yes |
| Evals written from prod failures | no | no | no | no | **yes** |
| Driven by coding agent over MCP | no | no | partial | no | **yes** |
| Fix PRs | no | no | no | no | **yes** |

Table stakes: cases in files, code checks + LLM judge with reasons, pass threshold, CI exit code, baseline diff. Differentiating: coding-agent-driven setup over MCP, judge calibration, failures feeding the dataset, fix PRs.

Sources: https://agnost.ai/evals/ , https://agnost.ai/ , https://agnost.ai/pricing/ , https://agnost.ai/llm-evaluation/metrics/ , https://docs.agnost.ai/llms.txt , https://docs.agnost.ai/online-evals.md , https://docs.agnost.ai/experiments.md , https://docs.agnost.ai/agnost-mcp-server.md , https://docs.agnost.ai/sdks.md , https://docs.agnost.ai/using-improvements.md , https://docs.agnost.ai/openapi.yaml , https://github.com/AgnostAI/skills , https://github.com/AgnostAI/create-evals , https://github.com/mclenhard/mcp-evals , https://www.promptfoo.dev/docs/providers/mcp/ , https://www.braintrust.dev/articles/best-mcp-testing-tools-agent-evals-2026 (vendor-written).

## 2. Our scope

**MVP (Phases 1-2): the offline loop, local-first, driven by a coding agent.**
A developer runs `claude mcp add alleval -- bunx alleval mcp`, says "set up evals for my agent", and the coding agent writes eval files, runs them, reads failures with judge reasoning, fixes the agent, re-runs, saves a baseline. A GitHub Action blocks PRs that regress.

Why this slice: it is the part of Agnost that needs no hosted backend, no ingestion and no UI, yet delivers the "test every change, block regressions" value. Our local stdio server can execute the agent, which Agnost's hosted server cannot - that removes their adapter-reports-back round trip entirely.

Deliberately **not** in the MVP:
- Web dashboard - the coding agent's chat and a Markdown report are the UI.
- Server-side LLM generation of checks / rows - the connected coding agent is the LLM; we ship it a guide.
- Database - eval definitions and baselines are files in git; runs are JSON files.
- Sandboxing, auth, multi-tenancy, billing.

**Later phases**
- Phase 3: MCP server as a target (Claude drives any MCP server's tools). Our addition, not an Agnost feature.
- Phase 4: judge calibration against labeled examples; turn failed rows / imported traces into dataset rows.
- Phase 5+ (not planned in detail): online evals (OTLP ingest, store, sampled judging, pass-rate trends, alerts), web dashboard, fix PRs, hosted multi-tenant service. Each needs a server and a database; decide after the MVP is in use.

## 3. Architecture

**Stack:** TypeScript on **Bun** (runtime, package manager, test runner). Dependencies: `@modelcontextprotocol/server` (+ `@modelcontextprotocol/client` for tests and Phase 3), `@anthropic-ai/sdk`, `zod`. Nothing else.

Why TS over Python: the TS MCP SDK is the reference implementation, `bunx`/`npx` is the standard way MCP servers and GitHub Actions are distributed, and a later web UI shares types. Why Bun over Node: eval files are TypeScript that we `import()` directly - Bun does that with no loader or build step (local Node is 22.12, which still needs a flag for type stripping).

**Components (one package, one process type)**

```
coding agent --MCP stdio--> alleval mcp --spawns--> alleval run <experiment> --run-id X
                                 |                        |
CI / human --------------------- | ---------------------> |  (same command)
                                 |                        v
                                 |            for each row: target(input) -> output + trace
                                 |                        evaluators(row, output) -> score + reason
                                 '--reads--  .alleval/runs/X.json (written after every row)
```

- **CLI is the only execution path.** The MCP server never runs user code in-process; it spawns `alleval run` and reads the run file. Reasons: user code that prints to stdout would corrupt the stdio JSON-RPC stream; a fresh process always sees the agent's latest code (no module cache); a crashing agent cannot take the server down; CI and MCP cannot drift.
- **MCP tool arguments are names and filters only - never code or commands.** Everything executable comes from files in the repo, so the trust model equals `bun test`.

**Eval definition = one TS file + one JSONL file, checked into the repo**

```ts
// evals/support.eval.ts
import { defineExperiment } from "alleval";
import { runAgent } from "../src/agent";

export default defineExperiment({
  dataset: "./support.jsonl",
  target: async (input, ctx) => runAgent(input),          // or { command: ["python", "agent.py"] }
  evaluators: [
    { name: "cites-order-id", check: ({ output }) => /ORD-\d+/.test(output) },
    { name: "no-false-claims", judge: "Fail if the agent says an action happened that no tool call in the trace performed.", minimumScore: 0.9 },
  ],
  passThreshold: 0.75,
});
```

**Data model (all zod schemas in `src/types.ts`)**

| Entity | Shape | Lives in |
|---|---|---|
| Row | `{ id, input, expected_output?, metadata?, description? }` | `evals/<name>.jsonl` (git) |
| Target | function `(input, {id, metadata, signal}) => string \| {output, trace?}` or `{command, cwd?, env?}` (JSON `{id,input,metadata}` on stdin; stdout is `{output, trace?}` JSON or raw text; non-zero exit = row error). Never receives `expected_output`. | eval file |
| Evaluator | `{name, weight=1, minimumScore?}` + either `check(args) => boolean \| number 0..1 \| {score, reason} \| null` or `judge: string` (+ `model?`). `null` / judge "skip" excludes the row from that evaluator's mean. | eval file |
| TraceEvent | `{type: "tool_call", name, input, output?, error?, ms?}` or `{type: "message", role, text}` | run file |
| Run | `{id, experiment, startedAt, finishedAt?, git: {sha, dirty}, rows: [{id, output, error?, trace, ms, scores: {[evaluator]: {score, reason}}}], summary}` | `.alleval/runs/<id>.json` (gitignored) |
| Summary | `{evaluators: {[name]: {mean, n, skipped}}, overall, verdict: "passed" \| "failed", reasons[]}` - same rule as Agnost: fail if any evaluator mean < its `minimumScore` or weighted overall < `passThreshold` | inside Run |
| Baseline | `{runId, git, summary, rowScores}` (no outputs, so it is safe to commit) | `evals/<name>.baseline.json` (git) |

**LLM judge:** one Claude call per (row, judge evaluator) returning `{reason, verdict: "pass" | "fail" | "skip"}` via structured outputs (`client.messages.parse` + `zodOutputFormat`). Default model `claude-opus-5-5`, overridable per evaluator (`claude-sonnet-5-5`, `claude-haiku-5-5`). Constraints of the current models that shape the code: no `temperature`, no forced `tool_choice`, thinking cannot be disabled on Opus 5.5 (set `output_config.effort` explicitly), handle `stop_reason: "refusal"` as a skip with reason, enable server-side refusal fallbacks. Implementers must load the `claude-api` skill before writing `src/judge.ts` and check the MCP package README before writing `src/mcp.ts` - do not write SDK calls from memory.

**Should alleval expose itself as an MCP server? Yes - it is the primary interface.** (1) It is how Agnost onboards and operates, so it is the thing we are replicating. (2) The coding agent supplies all the authoring intelligence (reading the codebase, drafting rows and rubrics) for free, which is why the MVP needs no generation backend. (3) Local stdio means no auth, no hosting, and it can actually run the agent. The CLI stays as the second interface because CI needs it and the server is built on it.

## 4. Phased plan

Complexity tags: **low** = mechanical, **medium** = some design judgment, **high** = concurrency, protocol or prompt-quality sensitive.

### Phase 1 - the MCP core (engine + CLI + MCP server)

| # | Task | Files | Acceptance criteria | E2E test | Tag |
|---|---|---|---|---|---|
| 1.1 | Scaffold | `package.json` (bin `alleval` -> `src/cli.ts`), `tsconfig.json`, `.gitignore` (`.alleval/`), `git init` | `bun install`, `bun test`, `bunx tsc --noEmit` all succeed on an empty suite | run the three commands | low |
| 1.2 | Types + loader | `src/types.ts` (zod schemas, `defineExperiment`), `src/engine.ts` (`loadExperiment(path)`: import eval file, parse JSONL, validate, unique row ids, unique evaluator names) | Bad config returns a list of readable errors with file and row number, never a stack trace | `tests/engine.test.ts`: valid fixture loads; 4 broken fixtures each yield the expected error | medium |
| 1.3 | Targets | `src/engine.ts` (`runTarget`), `tests/fixtures/agent.ts` | Function and command targets both work; per-row timeout (default 120s) aborts via `signal` / kills the child; thrown error, non-zero exit and timeout become `row.error`; `expected_output` never reaches the target | Test runs the fixture agent both ways; a sleeping fixture row times out at a 200ms limit | medium |
| 1.4 | Checks + scoring | `src/engine.ts` (`score`, `summarize`) | boolean / number / `{score, reason}` / `null` normalized; a row with `error` scores 0 on every evaluator; weighted overall, `minimumScore` and `passThreshold` produce verdict + reasons exactly as defined in section 3 | Table-driven unit test of `summarize` covering skip, weight, minimum-fail, threshold-fail | medium |
| 1.5 | LLM judge | `src/judge.ts`, `tests/fixtures/fake-anthropic.ts` | Rubric + input + output + expected_output + trace rendered into one prompt; returns `{score: 1 \| 0 \| null, reason}`; refusal and API errors become a skipped score with the error as reason (they must not count as a pass or a fail); model per evaluator | Test points `ANTHROPIC_BASE_URL` at the fake server; asserts pass, fail, skip and a 500 response path | high |
| 1.6 | Run orchestration | `src/engine.ts` (`runExperiment`) | Rows run with bounded concurrency (default 4); run file is rewritten atomically (temp + rename) after every row; `git` sha/dirty recorded; optional `rowIds` filter; a killed process leaves a valid partial run file | Test runs the fixture experiment (6 rows, one deliberately bad), asserts file contents and that one row fails for the expected reason | high |
| 1.7 | CLI | `src/cli.ts` (`run <experiment> [--rows a,b] [--run-id X] [--concurrency N]`, `list`, `mcp`) via `util.parseArgs` | Prints a compact table + failing rows with reasons; exit 0 passed, 1 failed, 2 could not run; `list` prints experiments with row / evaluator counts or load errors | Test spawns `bun src/cli.ts run support` against fixtures and asserts stdout + exit code for a passing and a failing threshold | low |
| 1.8 | Authoring guide | `src/guide.md` | Tells a coding agent: file layout, both schemas, one worked example, how to write narrow pass/fail rubrics (one failure per judge), how to derive rows from code and logs, to point side-effecting tools at fakes or test accounts, and the run -> read failures -> fix -> re-run loop. Under 150 lines | Manual: fresh Claude Code session with only the MCP server writes a valid eval for `tests/fixtures/agent.ts` on the first try | high |
| 1.9 | MCP server | `src/mcp.ts` | stdio server with server `instructions` and 4 tools: `guide`, `list_experiments`, `run_experiment({experiment, row_ids?})`, `get_run({run_id? , row_id?})` (latest run by default; row detail returns full output + trace). `run_experiment` spawns the CLI, polls the run file once a second to send progress notifications, returns summary + failing rows (outputs truncated to 2k chars) + `run_id`. Nothing is ever written to stdout except protocol frames | `tests/mcp.e2e.test.ts`: SDK `Client` over stdio spawns `bun src/cli.ts mcp`, calls all 4 tools against fixtures, asserts results and at least one progress notification | medium |
| 1.10 | Real-client check | `README.md` (install + 10-line quickstart) | `claude mcp add alleval -- bun <repo>/src/cli.ts mcp` works in a scratch project; "set up and run evals for this agent" completes without manual edits | Manual, plus `ALLEVAL_LIVE=1 bun test tests/live.test.ts` (one real judge call, skipped by default) | medium |

### Phase 2 - regressions and CI (completes the MVP)

| # | Task | Files | Acceptance criteria | E2E test | Tag |
|---|---|---|---|---|---|
| 2.1 | Baseline + diff | `src/engine.ts` (`saveBaseline`, `compare`) | `compare(run, baseline)` returns per-evaluator deltas and row lists: regressed, fixed, new, removed. Rows are matched by id | Unit test with two hand-written runs | medium |
| 2.2 | Surface it | `src/cli.ts` (`baseline <run-id>`, `run --fail-on-regression`), `src/mcp.ts` (`set_baseline` tool; `run_experiment` / `get_run` include the diff when a baseline exists) | With `--fail-on-regression`, any row that passed in the baseline and fails now gives exit 1 even if thresholds pass | CLI test: save baseline, break the fixture agent via env var, re-run, assert exit 1 and the regressed row id | low |
| 2.3 | Markdown report | `src/cli.ts` (`run --report <path>`) | Verdict, score table with baseline deltas, regressed rows with judge reasons; valid GitHub-flavored Markdown | Snapshot test | low |
| 2.4 | GitHub Action | `action.yml` (composite: setup-bun, `bunx alleval run`, append report to `$GITHUB_STEP_SUMMARY`), `.github/workflows/ci.yml` (lint, typecheck, tests, and the action run against fixtures with the fake Anthropic server) | A PR to this repo shows a job summary; forcing a failing row turns the check red | Push a branch that breaks the fixture agent | medium |
| 2.5 | Publish | `package.json` (`files`, `engines`), release workflow | `bunx alleval@latest mcp` works from a clean machine | Run it in a temp dir | low |

2.5 status: package fields and pack check done; release workflow and `npm publish` deliberately left to the owner (irreversible, needs their npm account).

### Phase 3 - MCP server as a target

| # | Task | Files | Acceptance criteria | E2E test | Tag |
|---|---|---|---|---|---|
| 3.1 | Sample MCP server | `tests/fixtures/mcp-server.ts` | 3 tools: `add`, `get_order` (errors on unknown id), `refund` (records calls in memory, exposed via a 4th `debug_state` tool) | Listed and called from the SDK client in a test | low |
| 3.2 | `mcp` target | `src/mcp-target.ts`; `target: { mcp: {command} \| {url}, model?, system?, maxTurns=10 }` | Connects over stdio or streamable HTTP, lists tools, maps them to Claude tool definitions, runs a manual tool loop (parallel tool calls returned in one user message, `is_error` passed through), records every call as a `TraceEvent`, returns the final text. One connection per row so server state cannot leak between rows | Extend the fake Anthropic server to script `tool_use` turns; test asserts the trace contains `get_order` with the right arguments and that a deterministic check on the trace passes | high |
| 3.3 | Guide section | `src/guide.md` | Covers tool-selection, argument and "answer matches tool result" checks over the trace | Manual: Claude Code writes an eval for the sample server | medium |

### Phase 4 - trustworthy judges, self-maintaining datasets

| # | Task | Files | Acceptance criteria | E2E test | Tag |
|---|---|---|---|---|---|
| 4.1 | Judge calibration | `src/types.ts` (judge `examples: [{output, input?, expect: "pass" \| "fail"}]`), `src/cli.ts` (`calibrate <experiment>`), `src/mcp.ts` (`calibrate` tool) | Runs each judge over its examples, reports agreement rate and the disagreeing examples with judge reasons. The coding agent revises the rubric; we do not auto-tune | Fake server disagrees on one of four examples; assert 75% and the listed example | medium |
| 4.2 | Failures -> rows | `src/cli.ts` (`import <experiment> <file.jsonl>`), `src/mcp.ts` (`add_rows`) | Appends validated rows, de-duplicated by id, preserving source ids in `metadata`. Accepts our run-file rows and a minimal `{input, output, metadata}` JSONL | Import 3 rows twice; dataset grows by 3 | low |
| 4.3 | Repeat trials | `src/engine.ts` (`trials` per experiment) | Each row runs N times; row score is the mean; summary reports rows whose verdict flipped between trials | Fixture agent that alternates answers is reported as flaky | medium |

## 5. Testing strategy

- **Runner:** `bun test`. No test hits the network; CI needs no secrets.
- **Sample agent fixture** (`tests/fixtures/agent.ts`): deterministic support agent, usable as an imported function and as a stdin/stdout command. It has canned answers for 6 inputs, one of which claims a refund without a `refund` tool call in its trace, plus `sleep` and `crash` inputs. `FIXTURE_BREAK=1` flips a passing answer to a wrong one for regression tests.
- **Fake Anthropic server** (`tests/fixtures/fake-anthropic.ts`): `Bun.serve` on a random port implementing `POST /v1/messages`. Rule-based: for judge requests it returns verdict `fail` if the judged output contains `FAKE_FAIL`, `skip` for `FAKE_SKIP`, otherwise `pass`; a magic model name returns HTTP 500. Tests set `ANTHROPIC_BASE_URL` and a dummy key. This exercises the real SDK code path, so the product contains **no mock mode and no injection seams**. Phase 3 adds scripted `tool_use` replies (emit the tool call named in the prompt, then echo the tool result).
- **Recorded mode:** skipped on purpose - the rule-based fake covers every branch deterministically and cassettes go stale with each SDK bump. Add only if judge-prompt regressions need replaying real responses.
- **Sample MCP server fixture** (`tests/fixtures/mcp-server.ts`, Phase 3): described in 3.1.
- **Layers:** unit (scoring, compare, loader errors) -> CLI subprocess tests (stdout, exit codes) -> MCP e2e with the real SDK client over stdio -> opt-in live test (`ALLEVAL_LIVE=1`, one real judge call) -> manual Claude Code session per phase, which is the acceptance test that matters.
- **Gates on every PR:** `tsc --noEmit`, `bun test`, and alleval run on its own fixtures through the GitHub Action (dogfooding from 2.4).

## 6. Risks and open questions

1. **Direction** - Agnost's core is agent evals driven over MCP, not MCP-server evals. Confirm that is what we want before Phase 1 starts; the alternative is promoting Phase 3.
2. **Judge noise** - current Claude models reject `temperature`, so verdicts cannot be pinned. A gate near its threshold will flake. Mitigations in plan: narrow pass/fail rubrics (guide), calibration (4.1), trials (4.3). Agnost gates on a score lower bound; we may need the same.
3. **Long tool calls** - `run_experiment` blocks until the run ends. Claude Code tolerates this; some MCP clients time out near 60s even with progress notifications. Upgrade path is cheap because the run file is already written incrementally: return `run_id` immediately and let `get_run` poll.
4. **Side effects** - running an agent on dataset rows can send real emails or refunds. Agnost includes sandboxes; we only instruct (guide) to use fakes or test accounts. No sandbox is planned.
5. **Bun-only** - eval files are TS loaded by Bun. Python teams can evaluate a Python agent through the `command` target but must write checks in TS and install Bun. Agnost's code checks are Python. Revisit if Python shops are the audience.
6. **Cost** - default judge is `claude-opus-5-5` ($4 / $20 per MTok). `claude-haiku-5-5` ($0.10 / $0.50) is far cheaper for narrow pass/fail rubrics; the default is a product decision to make with calibration data, not a guess.
7. **Data in git** - datasets built from production conversations may contain personal data. Run files are gitignored; baselines hold scores only; dataset review stays a human step.
8. **MCP SDK** - both `@modelcontextprotocol/sdk` 1.32 and the split v2 packages (2.5) are live. Plan uses v2; fall back to v1 if a needed transport is missing.
9. **Unknowns about Agnost** - how judge tuning, failure-reason grouping and sandboxes work internally is not published; anything we build there is our own design.
10. **Open product questions** - Do we want a hosted service and dashboard at all, or stay a local dev tool? Is online evaluation of production traffic (the half of Agnost this plan defers) a priority? Both decide whether Phase 5 exists.
