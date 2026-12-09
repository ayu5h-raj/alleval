// Preloaded by bunfig.toml. One fake Anthropic (and OpenAI-compatible) server per test process: the judge client reads
// ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY once, on first use, and all test files share the process.
import { afterAll } from "bun:test";
import { startFakeAnthropic } from "./fixtures/fake-anthropic.ts";

export const fake = startFakeAnthropic();
// ALLEVAL_LIVE=1 keeps the real env for tests/live.test.ts (run that file alone).
if (process.env.ALLEVAL_LIVE !== "1") {
  process.env.ANTHROPIC_BASE_URL = fake.url;
  process.env.ANTHROPIC_API_KEY = "test-key";
  process.env.OPENAI_BASE_URL = `${fake.url}/v1`;
  process.env.OPENAI_API_KEY = "test-key";
}
afterAll(() => fake.stop());
