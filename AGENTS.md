# alleval - agent instructions

Local-first evals for AI agents (Bun + TypeScript). What it does and how to use it: README.md. Why it is built this way: docs/PLAN.md (amended by docs/PLAN_REVIEW.md) and docs/REVIEW_PHASE1.md.

## Commands

- `bun test` (all tests; no network, no API key: a fake Anthropic/OpenAI server is preloaded by tests/setup.ts)
- `bunx tsc --noEmit`
- `ALLEVAL_LIVE=1 bun test tests/live.test.ts` (one real judge call; run alone)
- `bun src/cli.ts <command> --root tests/fixtures/project` to try the CLI, `ui` for the dashboard

CI (.github/workflows/ci.yml) runs typecheck, tests, and the repo's own action (`uses: ./`) on the fixtures. Keep all three green and the suite non-flaky.

## Invariants (break one only on purpose, with a test)

- The CLI is the only execution path. `src/mcp.ts` and `src/ui/server.ts` never import user eval code: they spawn `src/cli.ts` (e.g. `list --json`, `calibrate --json`, `run`) or read run files.
- Nothing but protocol frames on stdout in `mcp` mode; machine-readable CLI output (`--json`) redirects `console.log` to stderr while user code loads.
- MCP tool arguments are names and filters only; experiment names must match a discovered `evals/*.eval.ts`, run ids match the id regex (no path traversal).
- A judge or API failure is an `error` score (verdict `error`, exit 2), never a pass or a skip. Exit codes: 0 passed, 1 failed/regressed, 2 could not run.
- Secrets never reach output, run files or reports (see tests/secrets.test.ts).
- `src/compare.ts` is pure (no Node imports): it is bundled into the browser UI too.
- `src/guide.md` is what coding agents read over MCP: keep it at or under 150 lines and true to the code.

## Conventions

- Minimal code: reuse before adding, stdlib/Bun/native first, no new dependencies without a strong reason, mark deliberate shortcuts with a `ponytail:` comment naming the ceiling.
- Every non-trivial branch gets a test; end-to-end tests drive the real CLI subprocess or the real MCP client over stdio.
- New model providers go through the `openai:` prefix (OpenAI-compatible API over `fetch`) in src/judge.ts and src/mcp-target.ts, not a new SDK.
- Never use the em dash character in code, docs or commit messages.
