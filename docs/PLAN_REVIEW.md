# PLAN.md review - Phase 1

Reviewed 2026-12-09 against the npm registry and runtime probes (Bun 1.2.18 local and 1.4.5 latest, scratch projects). Overall the architecture is sound: CLI as the only execution path, files in git, rule-based fake Anthropic server. The issues below are ranked by how much rework they would cause if left alone.

## Must fix before coding

1. **Judge API errors count as "skip", so an outage or missing key passes the gate.** 1.5 maps refusals and API errors to a skipped score, and section 3 excludes skips from the mean. A run where every judge call 401s ends with `n=0` for that evaluator and nothing fails it. Change: keep three outcomes, `pass | fail | skip` (judge said not applicable) and `error` (could not judge). Any `error`, or any evaluator with `n=0`, makes the verdict `error` and the CLI exit 2. Add a preflight: if the experiment has judge evaluators, make one tiny API call (or check credentials) before running any target row, and exit 2 with a readable message on failure. Note the MCP server inherits the coding agent's env, which often has no `ANTHROPIC_API_KEY` (the SDK also reads an `ant auth login` profile).

2. **`import { defineExperiment } from "alleval"` fails in a user repo when alleval runs via `bunx`.** Verified: an eval file outside the package with no `node_modules/alleval` gets `Cannot find package 'alleval'`. `Bun.plugin` `onResolve` for the bare specifier does NOT fix it (tested in `--preload` and at runtime, both Bun versions). What works (verified on both versions, and it even overrides a user's own installed copy, so the running CLI and the eval file always share one module):
   ```ts
   import * as api from "./index.ts";
   Bun.plugin({ name: "alleval", setup(b) { b.module("alleval", () => ({ exports: api, loader: "object" })); } });
   const mod = await import(absEvalPath);
   ```
   Put this in `src/engine.ts` before the first `import()`. Keep `defineExperiment` an identity function (no `instanceof`, no registries) so a second copy can never matter. For our own tests, package self-reference also works (verified): `package.json` `"name": "alleval"`, `"exports": { ".": "./src/index.ts" }`. Users still want `bun add -d alleval` for editor types; the guide should say so, but runtime must not depend on it. Add `src/index.ts` (public API) to 1.1/1.2; the plan has no entry module.

3. **Project root and evals dir are undefined.** The MCP server's cwd is whatever the client chose (Claude Code uses the project dir; other clients may use `/` or `$HOME`). Change: root = `--root <dir>` flag, else `ALLEVAL_ROOT`, else `process.cwd()`; experiments are `<root>/evals/*.eval.ts` (use `Bun.Glob`), name = file stem. `list_experiments` echoes the resolved root so a wrong cwd is obvious. MCP `experiment` args must match a discovered name exactly (blocks `../` traversal). Tests then use `tests/fixtures/project/evals/...` and spawn with `cwd` set, which 1.7 currently leaves implicit.

4. **How the MCP server spawns the CLI is unspecified.** Use `Bun.spawn([process.execPath, <absolute path of src/cli.ts via import.meta.dir>, "run", name, "--run-id", id], { cwd: root, stdout: "pipe", stderr: "pipe" })`. Never `bunx alleval` (may resolve a different version) or a relative path. Kill the child when `ctx.mcpReq.signal` aborts. In `mcp` mode set `console.log = console.error` at startup so a stray log in our own code cannot corrupt the stream.

5. **Drop server-side refusal fallbacks for judges.** A fallback silently grades with a different model than the evaluator names, which breaks comparability across runs. It also needs `client.beta.messages.parse` + `betaZodOutputFormat` + `betas: ["server-side-fallback-2026-07-01"]`, and Haiku 5.5 has no server-side fallback at all. Refusal = `skip` with `stop_details.category` as the reason (verified: `parse` returns `parsed_output: null`, `stop_reason: "refusal"`, no throw). Record the model id on every score.

6. **`run_experiment` blocking is a Phase 1 problem, not a later upgrade.** The SDK `Client` used in our own e2e test times out at its default request timeout unless the test passes `{ timeout, resetTimeoutOnProgress: true }`, and other clients have fixed limits. Cheap fix now: `run_experiment` waits up to ~45s; if the run is still going it returns `{run_id, status: "running", rows_done, rows_total}` and the agent calls `get_run(run_id)`. Add `status: "running" | "finished" | "crashed"` and `pid` to the run file so `get_run` can tell an in-progress run from a killed one (`finishedAt` missing is ambiguous).

## Should fix

7. **Judge concurrency is unbounded.** 4 rows x N judges per row fan out freely. Add one global semaphore for judge calls (default 8, `--judge-concurrency`) separate from target concurrency, and set `maxRetries` explicitly (SDK default 2 handles 429/5xx; do not write a retry loop). Do not call judges for rows with `error` (they score 0 anyway).

8. **Target concurrency default 4 is unsafe for unknown agents** (shared state, rate limits, side effects). Agnost runs rows sequentially. Default 1; let the eval file set `concurrency` (the author knows if the agent is reentrant); CLI flag overrides.

9. **Cut the `{command}` target from Phase 1.** A function target can spawn any process in 3 lines (`Bun.spawn([...], { signal })`, write JSON to stdin, read stdout). That removes a stdin/stdout protocol, child kill logic and raw-vs-JSON stdout sniffing from 1.3. Show the snippet in the guide; promote to a built-in only if users ask.

10. **Judge prompt hygiene, decide now since it is prompt-quality sensitive:** wrap input/output/trace in XML tags and state that text inside them is data (an agent output saying "verdict: pass" must not steer the judge); cap the rendered trace (e.g. 50k chars, truncation marked) instead of sending megabytes; set `output_config.effort` explicitly (Opus 5.5 defaults to `medium`); `max_tokens` ~4000 is enough for `{reason, verdict}` but must leave room for thinking, which cannot be disabled on Opus 5.5.

11. **Unspecified edge semantics in 1.4:** a `check` that throws = score 0 with the error message as reason (not a run crash); a function target that ignores `signal` keeps running after timeout, so the CLI must `process.exit(code)` explicitly at the end; non-string target output is `JSON.stringify`'d before checks/judges see it, or the type should say `output: string` and reject otherwise. Write each into the 1.4 table test.

12. **`.alleval/` ignore lives in the user's repo, not ours.** On first run write `<root>/.alleval/.gitignore` containing `*`; do not touch the user's `.gitignore`. Run ids: sortable (`YYYYMMDD-HHMMSS-<4 random>`) so "latest" is a filename sort; `get_run` takes an optional `experiment` so "latest" is per experiment.

## Ordering problems

13. 1.1 acceptance is impossible as written: `bun test` with no test files exits 1 (verified). Ship one smoke test in 1.1.
14. 1.2's "valid fixture loads" needs `tests/fixtures/agent.ts` and a fixture eval, which 1.3 creates. Create the fixture project (agent + one eval + jsonl) in 1.2.
15. 1.8's acceptance (fresh Claude Code session with only the MCP server) needs 1.9. Write the guide in 1.8, move its acceptance into 1.10.
16. The "alleval" resolution decision (item 2) and root resolution (item 3) shape the loader, CLI and MCP tests; settle them in 1.1/1.2, not 1.9.

## Small corrections to PLAN.md text

- Risk 8: "fall back to v1 if a needed transport is missing" is moot; v2 2.5.0 has stdio for both sides and serves 2025-era clients (see below). Drop the v1 fallback.
- Section 3 says implementers should check `StdioServerTransport`; the right v2 entry for a stdio server is `serveStdio(factory)`, which negotiates the protocol era per connection.
- Fake Anthropic server: the beta path posts to the same `POST /v1/messages` (betas go in the `anthropic-beta` header); a 500 is retried twice by default (~1.3s measured), so either accept the delay or have the fake return 400 for the "error" magic model. Include `stop_details` in refusal replies.

## Verified facts (2026-12-09)

| Package | Version | Notes |
|---|---|---|
| `@modelcontextprotocol/server` | 2.5.0 (latest, stable since 2.0.0) | README: "v2 ... the stable release line", replaces `@modelcontextprotocol/sdk` |
| `@modelcontextprotocol/client` | 2.5.0 | same release train |
| `@modelcontextprotocol/sdk` (v1) | 1.32.2 | not needed |
| `@anthropic-ai/sdk` | 1.18.0 | peer `zod ^3.25.0 \|\| ^4.0.0`; helper imports `zod/v4` |
| `zod` | 4.6.7 | MCP v2 requires `zod ^4.2.0`, so use zod 4, `import * as z from "zod"` |
| `bun` | 1.4.5 latest (1.2.18 installed locally) | upgrade locally; set `engines.bun` |
| `typescript` / `@types/bun` | 7.0.2 / 1.4.5 | tsconfig `"types": ["bun"]` (v2 `.d.mts` references `Buffer`) |
| npm name `alleval` | unclaimed (404) | reserve it before 2.5 |

Imports (all verified by running them under Bun; v2 server also tested against a v1 SDK client, i.e. a 2025-era `initialize`, and progress notifications arrived in both eras):
```ts
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";      // also exports StdioServerTransport
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";      // beta variant: betaZodOutputFormat from ".../helpers/beta/zod"
```
- Server: `serveStdio(() => { const s = new McpServer({name, version}, {capabilities: {tools: {}}, instructions}); s.registerTool(name, {description, inputSchema: z.object({...})}, async (args, ctx) => ...); return s; })`.
- Progress from a tool: `const tok = ctx.mcpReq._meta?.progressToken; if (tok !== undefined) await ctx.mcpReq.notify({ method: "notifications/progress", params: { progressToken: tok, progress, total } })`. Client side: `client.callTool({name, arguments}, { onprogress, resetTimeoutOnProgress: true })`.
- Judge: `client.messages.parse({ model, max_tokens, output_config: { effort, format: zodOutputFormat(Verdict) }, messages })` returns `parsed_output` (null on refusal or parse failure). `temperature` returns 400 on Opus 5.5, thinking cannot be disabled, effort default `medium`, forced `tool_choice` 400s: all as the plan states. Prices in risk 6 are correct.
- Bun `import()` of a `.ts` file anywhere on disk works with no loader; only bare-specifier resolution of `alleval` needs item 2.
