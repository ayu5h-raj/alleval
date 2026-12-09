import { afterAll, expect, test } from "bun:test";
import { judge, preflightJudges } from "../src/judge.ts";

// A hostile gateway that echoes the Authorization header back in every error body.
const echo = Bun.serve({ port: 0, fetch: (req) => new Response(`bad request, you sent ${req.headers.get("authorization")}`, { status: req.url.endsWith("/models") ? 401 : 400 }) });
const saved = { base: process.env.OPENAI_BASE_URL, key: process.env.OPENAI_API_KEY };
const KEY = "sk-test-secret-1234567890";
afterAll(() => {
  echo.stop(true);
  process.env.OPENAI_BASE_URL = saved.base;
  process.env.OPENAI_API_KEY = saved.key;
});

test("an echoed API key in an upstream error body is redacted", async () => {
  process.env.OPENAI_API_KEY = KEY;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${echo.port}/v1`;
  const s = await judge("rubric", { input: "i", output: "o", trace: [] }, "openai:any");
  expect(s.error).toBe(true);
  expect(s.reason).toContain("[redacted]"); // the body was really read and scrubbed
  expect(s.reason).not.toContain(KEY);
  const pre = await preflightJudges(["openai:any"]); // 401: body never shown
  expect(pre).toContain("OPENAI_API_KEY");
  expect(pre).not.toContain(KEY);
});

test("credentials in OPENAI_BASE_URL are never printed", async () => {
  process.env.OPENAI_API_KEY = KEY;
  process.env.OPENAI_BASE_URL = `http://user:hunter2@127.0.0.1:${echo.port}/v1`;
  const s = await judge("rubric", { input: "i", output: "o", trace: [] }, "openai:any");
  const pre = await preflightJudges(["openai:any"]);
  for (const text of [s.reason ?? "", pre ?? ""]) {
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain(KEY);
  }
});
