// Rule-based fake of the Anthropic API for tests. Point ANTHROPIC_BASE_URL at `url`.
// Also OpenAI-compatible (point OPENAI_BASE_URL at `${url}/v1`): POST /v1/chat/completions with the same rules
// (FAKE_LENGTH -> finish_reason "length"), GET /v1/models lists only "gpt-fake".
// Messages rules (applied to the <output_xxxx> section of the user message):
//   FAKE_FAIL -> fail, FAKE_SKIP -> skip, FAKE_REFUSE -> refusal, else pass.
// Model "fake-error" -> 400. Model id "fake-missing" -> 404 on models.retrieve.
// Missing key or key "bad-key" (x-api-key or Authorization: Bearer) -> 401.
// Set `delayMs` to slow down message replies; `maxInFlight` records peak concurrent message requests.
// Requests with `tools` (mcpTarget) are scripted by the user messages instead, see agentTurn.

const error = (status: number, type: string, message: string) =>
  Response.json({ type: "error", error: { type, message }, request_id: "req_fake" }, { status });

function judgedOutput(body: any): string {
  const msg = body.messages?.findLast((m: any) => m.role === "user");
  const text = typeof msg?.content === "string" ? msg.content : (msg?.content ?? []).map((b: any) => b.text ?? "").join("");
  const m = text.match(/<output_(\w+)>\n([\s\S]*)\n<\/output_\1>/);
  return m ? m[2]! : text;
}

function message(model: string, content: any[], stop_reason: string, stop_details: any = null) {
  return Response.json({
    id: `msg_fake_${crypto.randomUUID()}`,
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason,
    stop_sequence: null,
    stop_details,
    usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  });
}

// Plain-text user message: one tool call per "CALL <tool> <json-args>" line ("LOOP" anywhere in the first
// message: call add forever; "TRUNCATE": the final text turn is cut off). Tool results: "RESULT: " + their texts joined by " | ".
// `last` is the latest user text, or null when the latest turn is tool results.
function script(first: string, last: string | null, results: string[]) {
  const calls = first.includes("LOOP")
    ? [["add", '{"a":1,"b":1}']]
    : last !== null ? [...last.matchAll(/^CALL (\S+) (.*)$/gm)].map((m) => [m[1]!, m[2]!]) : [];
  const text = results.length ? `RESULT: ${results.join(" | ")}` : `no tool calls for: ${first}`;
  return { calls, text, truncate: first.includes("TRUNCATE") };
}

// Anthropic shapes; "ERROR " before is_error results.
function agentTurn(body: any): [any[], string] {
  const last = body.messages.at(-1).content;
  const results = Array.isArray(last) ? last.filter((b: any) => b.type === "tool_result").map((r: any) => (r.is_error ? "ERROR " : "") + r.content) : [];
  const { calls, text, truncate } = script(String(body.messages[0].content), typeof last === "string" ? last : null, results);
  if (calls.length) {
    return [calls.map(([name, args]) => ({ type: "tool_use", id: `toolu_${crypto.randomUUID()}`, name, input: JSON.parse(args!) })), "tool_use"];
  }
  return [[{ type: "text", text }], truncate ? "max_tokens" : "end_turn"];
}

// OpenAI shapes: tool results are the trailing role "tool" messages (errors carry the "ERROR: " prefix in their content).
function openaiTurn(body: any): [any, string] {
  const msgs = body.messages.filter((m: any) => m.role !== "system");
  const tail = msgs.slice(msgs.findLastIndex((m: any) => m.role !== "tool") + 1);
  const { calls, text, truncate } = script(String(msgs[0].content), tail.length ? null : String(msgs.at(-1).content), tail.map((m: any) => m.content));
  if (calls.length) {
    const tool_calls = calls.map(([name, args]) => ({ id: `call_${crypto.randomUUID()}`, type: "function", function: { name, arguments: args } }));
    return [{ content: null, tool_calls }, "tool_calls"];
  }
  return [{ content: text }, truncate ? "length" : "stop"];
}

function completion(model: string, message: any, finish_reason: string) {
  return Response.json({
    id: `chatcmpl_fake_${crypto.randomUUID()}`,
    object: "chat.completion",
    created: 0,
    model,
    choices: [{ index: 0, message: { role: "assistant", refusal: null, ...message }, finish_reason }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  });
}

export function startFakeAnthropic() {
  const fake = { url: "", requests: [] as any[], delayMs: 0, noModels: false, inFlight: 0, maxInFlight: 0, stop: () => server.stop(true) };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // SDK 1.x sends the API key as "Authorization: Bearer <key>"; older clients use x-api-key.
      const key = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (!key || key === "bad-key") return error(401, "authentication_error", "invalid x-api-key");
      const { pathname } = new URL(req.url);

      if (req.method === "GET" && pathname === "/v1/models") {
        if (fake.noModels) return error(404, "not_found_error", "no /models");
        return Response.json({ object: "list", data: [{ id: "gpt-fake", object: "model", created: 0, owned_by: "fake" }] });
      }

      if (req.method === "POST" && pathname === "/v1/chat/completions") {
        const body = await req.json();
        fake.requests.push(body);
        fake.maxInFlight = Math.max(fake.maxInFlight, ++fake.inFlight);
        await Bun.sleep(fake.delayMs).finally(() => fake.inFlight--);
        if (body.model === "fake-error") return Response.json({ error: { message: "fake-error model always fails", type: "invalid_request_error" } }, { status: 400 });
        if (body.tools && String(body.messages[0].content).includes("ERR_AFTER_TOOL") && body.messages.some((m: any) => m.role === "tool")) {
          return Response.json({ error: { message: "boom", type: "invalid_request_error" } }, { status: 400 });
        }
        if (body.tools) return completion(body.model, ...openaiTurn(body));
        const out = judgedOutput(body);
        if (out.includes("FAKE_REFUSE")) return completion(body.model, { content: null, refusal: "fake refusal" }, "stop");
        if (out.includes("FAKE_LENGTH")) return completion(body.model, { content: '{"reason":"cut' }, "length");
        const verdict = out.includes("FAKE_FAIL") ? "fail" : out.includes("FAKE_SKIP") ? "skip" : "pass";
        return completion(body.model, { content: JSON.stringify({ reason: `fake judge says ${verdict}`, verdict }) }, "stop");
      }

      const model = pathname.match(/^\/v1\/models\/([^/]+)$/)?.[1];
      if (req.method === "GET" && model) {
        if (model === "fake-missing") return error(404, "not_found_error", `model: ${model}`);
        return Response.json({ type: "model", id: model, display_name: model, created_at: "2026-01-01T00:00:00Z" });
      }

      if (req.method === "POST" && pathname === "/v1/messages") {
        const body = await req.json();
        fake.requests.push(body);
        fake.maxInFlight = Math.max(fake.maxInFlight, ++fake.inFlight);
        await Bun.sleep(fake.delayMs).finally(() => fake.inFlight--);
        if (body.model === "fake-error") return error(400, "invalid_request_error", "fake-error model always fails");
        if (body.tools) return message(body.model, ...agentTurn(body));
        const out = judgedOutput(body);
        if (out.includes("FAKE_REFUSE")) {
          return message(body.model, [], "refusal", { type: "refusal", category: "cyber", explanation: "fake refusal" });
        }
        const verdict = out.includes("FAKE_FAIL") ? "fail" : out.includes("FAKE_SKIP") ? "skip" : "pass";
        const json = JSON.stringify({ reason: `fake judge says ${verdict}`, verdict });
        return message(body.model, [{ type: "text", text: json }], "end_turn");
      }
      return error(404, "not_found_error", `no route ${req.method} ${pathname}`);
    },
  });
  fake.url = server.url.origin;
  return fake;
}
