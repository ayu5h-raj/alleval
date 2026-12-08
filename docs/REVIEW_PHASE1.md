# Phase 1 implementation review - consolidated

Reviewers: Opus (feature-dev code-reviewer) and Sonnet (independent). Codex review failed (expired login).
Real-client check (headless Claude Code + MCP only, scratch project): PASS, planted refund bug caught, 0 tool errors.

## Accepted, fixed in the follow-up batch

| # | Finding | Source | Fix |
|---|---|---|---|
| 1 | `list_experiments` imports user code inside the long-lived MCP server: stale module cache after edits, stdout corruption, crash risk. Violates "CLI is the only execution path" | both | MCP spawns `cli.ts list --json` |
| 2 | `row_ids` re-run of a subset returns verdict `error` when an evaluator skips every selected row | Opus | Run records `partial`; `n === 0` is `error` only on full runs, a reason otherwise |
| 3 | Crashed run gives no cause; uncaught rejection in user code exits 1 (reads as "failed") and leaves status `running` | both | `Run.error`; CLI process handlers mark crashed + exit 2; MCP includes stderr tail when status is not finished |
| 4 | Agent output can close the judge's data tag and inject instructions | Opus | Per-call random tag suffix; instructions restated after the data |
| 5 | Row ids with commas or a leading `-` break `--rows` | both | Repeated `--rows=<id>`, no comma splitting |
| 6 | `get_run` omits n / skipped / errors that the guide promises; `failing_rows` uncapped | Sonnet | Include them; cap failing rows at 20 with a total count |
| 7 | Run children orphaned when the MCP server exits | Sonnet | Kill active children on shutdown |
| 8 | Corrupt run file throws in `readRun`; no per-call judge timeout; preflight mislabels non-API errors | Sonnet | Return null; SDK `timeout`; accurate message |
| 9 | Guide: agent called `list_experiments` before writing files; ignored judges | real-client | Guide wording |

## Declined

- Judge refusals as `error` instead of skip (Sonnet 8): refusal means the judge declined to grade; the plan review chose skip. Revisit with calibration data (Phase 4).
