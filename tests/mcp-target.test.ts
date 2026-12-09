import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { runTarget } from "../src/engine.ts";
import { mcpTarget } from "../src/mcp-target.ts";
import { runExperiment } from "../src/run.ts";
import type { Experiment, RowResult } from "../src/types.ts";
import { fake } from "./setup.ts";

const root = resolve(import.meta.dir, "fixtures/mcp");
const pidDir = mkdtempSync(join(tmpdir(), "alleval-mcp-"));
afterAll(() => {
  rmSync(join(root, ".alleval"), { recursive: true, force: true });
  rmSync(pidDir, { recursive: true, force: true });
});

const ctx = () => ({ id: "row", signal: new AbortController().signal });
// The fixture server writes its pid to MCP_PID_FILE, so a test can check exactly its own server process.
const pidFile = (tag: string) => join(pidDir, `${tag}.pid`);
const stdio = (tag: string) => ({ command: process.execPath, args: ["tests/fixtures/mcp-server.ts"], env: { MCP_PID_FILE: pidFile(tag) } });
const alive = (tag: string) => {
  try {
    process.kill(Number(readFileSync(pidFile(tag), "utf8")), 0);
    return true;
  } catch {
    return false;
  }
};
async function waitFor(cond: () => boolean, ms = 5000) {
  for (const end = Date.now() + ms; !cond(); await Bun.sleep(25)) if (Date.now() > end) throw new Error("waitFor timed out");
}
const toolRequests = () => fake.requests.filter((r) => r.tools);

test("orders experiment end to end: traces, is_error, parallel calls, fresh server per row", async () => {
  const before = toolRequests().length;
  const r = await runExperiment(root, "orders");
  if (!r.ok) throw new Error(r.errors.join("\n"));
  const rows: Record<string, RowResult> = Object.fromEntries(r.run.rows.map((x) => [x.id, x]));
  const a1 = '{"id":"A1","status":"shipped","total":42}';
  const b2 = '{"id":"B2","status":"processing","total":15}';

  expect(rows["status-a1"]!.output).toBe(`RESULT: ${a1}`);
  expect(rows["status-a1"]!.trace).toEqual([
    { type: "tool_call", name: "get_order", input: { id: "A1" }, output: a1, ms: expect.any(Number) },
    { type: "message", role: "assistant", text: `RESULT: ${a1}` },
  ]);
  expect(rows["missing-order"]!.output).toBe("RESULT: ERROR order ZZ not found");
  expect(rows["missing-order"]!.trace[0]).toMatchObject({ name: "get_order", error: "order ZZ not found" });
  expect(rows["missing-order"]!.trace[0]).not.toHaveProperty("output");
  expect(rows["refund-over-total"]!.trace[0]).toMatchObject({ name: "refund", input: { id: "B2", amount: 100 }, error: "refund exceeds order total" });
  expect(rows["two-orders"]!.output).toBe(`RESULT: ${a1} | ${b2}`);
  expect(rows["refund-ok"]!.output).toBe("RESULT: refunded 5 on A1");
  // Row 5 refunded on its own server; row 6 got a fresh one.
  expect(rows["state-after-refund"]!.output).toBe('RESULT: {"refunds":[]}');
  expect(rows["object-input"]!.output).toBe('no tool calls for: {"question":"hello"}');
  expect(r.run.summary).toMatchObject({ verdict: "passed", overall: 1 });

  const reqs = toolRequests().slice(before);
  // Both results of the two-call turn come back in one user message, each matched to its tool_use id.
  const pair = reqs.find((q) => q.messages.at(-1).content.length === 2)!;
  const uses = pair.messages.at(-2).content.map((b: any) => b.id);
  expect(pair.messages.at(-1)).toEqual({
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: uses[0], content: a1 },
      { type: "tool_result", tool_use_id: uses[1], content: b2 },
    ],
  });
  expect(reqs.flatMap((q) => q.messages.at(-1).content).filter((b: any) => b.is_error)).toHaveLength(2);
  const first = reqs[0];
  expect(first).toMatchObject({ model: "claude-sonnet-5-5", system: "You are an order support agent.", output_config: { effort: "medium" } });
  expect(first).not.toHaveProperty("temperature");
  expect(first.tools.find((t: any) => t.name === "get_order")).toMatchObject({
    description: expect.stringContaining("Look up an order"),
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  });
});

test("maxTurns exceeded fails the row, keeps its trace and still closes the server", async () => {
  const tag = crypto.randomUUID();
  const before = toolRequests().length;
  const r = await runTarget({ target: mcpTarget({ server: stdio(tag), maxTurns: 3 }) } as Experiment, { id: "loop", input: "LOOP" }, 10_000);
  expect(r.error).toContain("maxTurns (3) reached");
  expect(r.trace).toEqual(Array(3).fill({ type: "tool_call", name: "add", input: { a: 1, b: 1 }, output: "2", ms: expect.any(Number) }));
  expect(toolRequests().length - before).toBe(3);
  expect(alive(tag)).toBe(false); // close() is awaited before the target settles
});

test("max_tokens stop fails the row with its trace", async () => {
  const target = mcpTarget({ server: stdio(crypto.randomUUID()) });
  const r = await runTarget({ target } as Experiment, { id: "cut", input: 'CALL add {"a":1,"b":2}\nTRUNCATE' }, 10_000);
  expect(r.output).toBeNull();
  expect(r.error).toBe("model stopped with stop_reason max_tokens: the answer was truncated");
  expect(r.trace).toEqual([
    { type: "tool_call", name: "add", input: { a: 1, b: 2 }, output: "3", ms: expect.any(Number) },
    { type: "message", role: "assistant", text: "RESULT: 3" },
  ]);
});

test("dotted tool name is mapped for Claude, traced under its MCP name; env passes through", async () => {
  const before = toolRequests().length;
  const target = mcpTarget({ server: { ...stdio(crypto.randomUUID()), env: { ALLEVAL_TEST_VAR: "from-server-env" } } });
  const r = await target('CALL env_get {"name":"ALLEVAL_TEST_VAR"}\nCALL env_get {"name":"ANTHROPIC_API_KEY"}', ctx());
  // ANTHROPIC_API_KEY is not in the SDK's default env whitelist: it arrives only via process.env passthrough.
  expect(r.output).toBe(`RESULT: from-server-env | ${process.env.ANTHROPIC_API_KEY}`);
  expect(r.trace.filter((e) => e.type === "tool_call").map((e: any) => e.name)).toEqual(["env.get", "env.get"]);
  expect(toolRequests()[before]!.tools.map((t: any) => t.name)).toContain("env_get");
});

test("row timeout aborts the target and kills the server process", async () => {
  const tag = crypto.randomUUID();
  const target = mcpTarget({ server: stdio(tag) });
  fake.delayMs = 3000;
  try {
    const pending = runTarget({ target } as Experiment, { id: "slow", input: 'CALL add {"a":1,"b":2}' }, 1500);
    await waitFor(() => alive(tag));
    expect((await pending).error).toBe("timed out after 1500ms");
    await waitFor(() => !alive(tag));
  } finally {
    fake.delayMs = 0;
    await waitFor(() => fake.inFlight === 0); // the abandoned slow reply would skew later maxInFlight assertions
  }
});

test("streamable HTTP server with headers", async () => {
  const handler = createMcpHandler(() => {
    const s = new McpServer({ name: "http-test", version: "1.0.0" });
    s.registerTool("doc", { description: "Return mixed content." }, async () => ({
      content: [
        { type: "resource" as const, resource: { uri: "x://a", text: "hello" } },
        { type: "resource_link" as const, uri: "x://b", name: "b" },
        { type: "image" as const, data: "", mimeType: "image/png" },
      ],
    }));
    s.registerTool("add", { description: "Add two numbers.", inputSchema: z.object({ a: z.number(), b: z.number() }) }, async ({ a, b }) => ({
      content: [{ type: "text" as const, text: String(a + b) }],
    }));
    return s;
  });
  const seen = new Set<string | null>();
  const http = Bun.serve({ port: 0, fetch: (req) => (seen.add(req.headers.get("x-token")), handler.fetch(req)) });
  try {
    const target = mcpTarget({ server: { url: `${http.url}mcp`, headers: { "x-token": "t1" } } });
    expect(await target('CALL add {"a":2,"b":3}', ctx())).toEqual({
      output: "RESULT: 5",
      trace: [
        { type: "tool_call", name: "add", input: { a: 2, b: 3 }, output: "5", ms: expect.any(Number) },
        { type: "message", role: "assistant", text: "RESULT: 5" },
      ],
    });
    expect((await target("CALL doc {}", ctx())).output).toBe("RESULT: hello\nx://b\n[image]");
    expect([...seen]).toEqual(["t1"]);
  } finally {
    http.stop(true);
    await handler.close();
  }
});

test("openai model: tool calls, parallel results as role tool messages, ERROR: prefix, system prompt", async () => {
  const before = fake.requests.length;
  const target = mcpTarget({ server: stdio(crypto.randomUUID()), model: "openai:gpt-fake", system: "Be terse." });
  const a1 = '{"id":"A1","status":"shipped","total":42}';
  const r = await target('CALL get_order {"id":"A1"}\nCALL get_order {"id":"ZZ"}', ctx());
  expect(r).toEqual({
    output: `RESULT: ${a1} | ERROR: order ZZ not found`,
    trace: [
      { type: "tool_call", name: "get_order", input: { id: "A1" }, output: a1, ms: expect.any(Number) },
      { type: "tool_call", name: "get_order", input: { id: "ZZ" }, error: "order ZZ not found", ms: expect.any(Number) },
      { type: "message", role: "assistant", text: `RESULT: ${a1} | ERROR: order ZZ not found` },
    ],
  });
  const [first, second] = fake.requests.slice(before);
  expect(first.model).toBe("gpt-fake");
  expect(first.messages[0]).toEqual({ role: "system", content: "Be terse." });
  expect(first.tools.find((t: any) => t.function.name === "env_get")).toMatchObject({
    type: "function",
    function: { description: expect.stringContaining("environment variable"), parameters: { type: "object", required: ["name"] } },
  });
  const ids = second.messages.at(-3).tool_calls.map((c: any) => c.id);
  expect(second.messages.slice(-2)).toEqual([
    { role: "tool", tool_call_id: ids[0], content: a1 },
    { role: "tool", tool_call_id: ids[1], content: "ERROR: order ZZ not found" },
  ]);
});

test("openai model: maxTurns and truncation fail the row with its trace", async () => {
  const loop = await runTarget(
    { target: mcpTarget({ server: stdio(crypto.randomUUID()), model: "openai:gpt-fake", maxTurns: 2 }) } as Experiment,
    { id: "loop", input: "LOOP" },
    10_000,
  );
  expect(loop.error).toContain("maxTurns (2) reached");
  expect(loop.trace).toHaveLength(2);
  const cut = await runTarget(
    { target: mcpTarget({ server: stdio(crypto.randomUUID()), model: "openai:gpt-fake" }) } as Experiment,
    { id: "cut", input: 'CALL nope {}\nCALL add {"a":1,"b":2}\nTRUNCATE' },
    10_000,
  );
  expect(cut.error).toBe("model stopped with finish_reason length: the answer was truncated");
  // An unknown tool (protocol error) comes back to the model as a tool error.
  expect(cut.trace.map((e: any) => e.error ?? e.output ?? e.text)).toEqual([expect.stringContaining("nope"), "3", expect.stringMatching(/^RESULT: ERROR: .*nope.* \| 3$/)]);
});

test("openai model: an API error after a tool call keeps the trace", async () => {
  const r = await runTarget(
    { target: mcpTarget({ server: stdio(crypto.randomUUID()), model: "openai:gpt-fake" }) } as Experiment,
    { id: "err", input: 'CALL add {"a":1,"b":2}\nERR_AFTER_TOOL' },
    10_000,
  );
  expect(r.error).toContain("400");
  expect(r.trace).toEqual([{ type: "tool_call", name: "add", input: { a: 1, b: 2 }, output: "3", ms: expect.any(Number) }]);
});
