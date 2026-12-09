// Shared contracts. Everything else in alleval is written against these types.
import * as z from "zod";

export type TraceEvent =
  | { type: "tool_call"; name: string; input?: unknown; output?: unknown; error?: string; ms?: number }
  | { type: "message"; role: string; text: string };

// One line of an experiment's JSONL dataset.
export const RowSchema = z.object({
  id: z.string().min(1),
  input: z.unknown().refine((v) => v !== undefined, "input is required"),
  expected_output: z.unknown().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  description: z.string().optional(),
});
export type Row = z.infer<typeof RowSchema>;

// The target never sees expected_output.
export interface TargetContext {
  id: string;
  metadata?: Record<string, unknown>;
  signal: AbortSignal;
}
export type TargetResult = string | { output: string; trace?: TraceEvent[] };
export type Target = (input: unknown, ctx: TargetContext) => TargetResult | Promise<TargetResult>;

export interface CheckArgs {
  input: unknown;
  output: string;
  expected_output?: unknown;
  metadata?: Record<string, unknown>;
  trace: TraceEvent[];
}
// boolean -> 1/0, number in [0,1], null = skip (row excluded from this evaluator's mean).
export type CheckResult = boolean | number | { score: number; reason?: string } | null;

interface EvaluatorBase {
  name: string;
  weight?: number; // default 1
  minimumScore?: number; // evaluator mean below this fails the run
}
export interface JudgeExample {
  output: string;
  input?: unknown;
  expected_output?: unknown;
  trace?: TraceEvent[];
  expect: "pass" | "fail";
}
export type CheckEvaluator = EvaluatorBase & {
  check: (args: CheckArgs) => CheckResult | Promise<CheckResult>;
};
export type JudgeEvaluator = EvaluatorBase & {
  judge: string; // rubric: pass/fail criteria in plain words
  model?: string; // default $ALLEVAL_JUDGE_MODEL, else DEFAULT_JUDGE_MODEL; "openai:<model>" for OpenAI-compatible APIs
  examples?: JudgeExample[]; // labeled cases for `alleval calibrate`
};
export type Evaluator = CheckEvaluator | JudgeEvaluator;

export interface Experiment {
  dataset: string; // path relative to the eval file
  target: Target;
  evaluators: Evaluator[];
  passThreshold: number; // weighted overall below this fails the run
  concurrency?: number; // rows in flight, default 1
  timeoutMs?: number; // per row, default 120_000
  trials?: number; // runs per row, default 1; row scores are the mean over trials
}

export const DEFAULT_JUDGE_MODEL = "claude-opus-5-5";

// score: 0..1, or null when skipped / errored.
// error: true means the evaluator could not produce a verdict (API failure, check threw is NOT this: a throwing check scores 0).
export interface Score {
  score: number | null;
  reason?: string;
  error?: true;
  model?: string; // judge model id, when a judge produced this score
}

export interface RowResult {
  id: string;
  input?: unknown; // copied from the dataset row so results are readable on their own (optional: older run files lack it)
  expected_output?: unknown;
  output: string | null; // null when the target errored
  error?: string; // target threw / timed out; every evaluator then scores 0 without being called
  trace: TraceEvent[];
  ms: number;
  scores: Record<string, Score>; // with trials > 1: per-evaluator mean over trials; output/error/trace/ms are trial 1's
  trials?: Pick<RowResult, "output" | "error" | "trace" | "ms" | "scores">[]; // only when trials > 1
  flaky?: true; // trials disagree on pass/fail
}

export interface EvaluatorSummary {
  mean: number | null; // null when n === 0
  n: number; // rows scored
  skipped: number;
  errors: number;
}

// verdict "error": any evaluator had an error score, or an evaluator scored zero rows. CLI exit 2.
export interface Summary {
  evaluators: Record<string, EvaluatorSummary>;
  overall: number | null;
  verdict: "passed" | "failed" | "error";
  reasons: string[];
  flaky?: string[]; // row ids whose trials disagree; present only when trials > 1
}

export interface Run {
  id: string; // sortable: YYYYMMDD-HHMMSS-xxxx
  experiment: string;
  status: "running" | "finished" | "crashed";
  pid: number;
  startedAt: string;
  finishedAt?: string;
  git: { sha: string | null; dirty: boolean };
  rowsTotal: number;
  partial?: true; // run was filtered to a subset of rows (row_ids / --rows)
  error?: string; // why the run crashed, when status is "crashed"
  rows: RowResult[];
  summary?: Summary; // present once finished
}

// evals/<experiment>.baseline.json, committed to git: scores only, no inputs or outputs.
export interface Baseline {
  runId: string;
  experiment: string;
  git: Run["git"];
  createdAt: string;
  summary: Summary;
  rows: Record<string, { scores: Record<string, number | null> }>;
}
