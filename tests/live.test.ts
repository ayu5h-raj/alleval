// Opt-in: ALLEVAL_LIVE=1 bun test tests/live.test.ts  (real API, needs ANTHROPIC_API_KEY; run this file alone).
import { expect, test } from "bun:test";
import { judge } from "../src/judge.ts";

const rubric = "Pass if the output correctly states that the capital of France is Paris. Fail otherwise.";
const args = (output: string) => ({ input: "What is the capital of France?", output, trace: [] });

test.skipIf(process.env.ALLEVAL_LIVE !== "1")(
  "real judge scores a correct answer 1 and a wrong answer 0",
  async () => {
    const model = "claude-haiku-5-5";
    const [good, bad] = await Promise.all([
      judge(rubric, args("The capital of France is Paris."), model),
      judge(rubric, args("The capital of France is Berlin."), model),
    ]);
    expect(good.error).toBeUndefined();
    expect(good.score).toBe(1);
    expect(bad.error).toBeUndefined();
    expect(bad.score).toBe(0);
  },
  60_000,
);
