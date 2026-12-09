// Rule-based fake of the Anthropic API for tests. Point ANTHROPIC_BASE_URL at `url`.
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

// Plain-text user message: one tool_use per "CALL <tool> <json-args>" line ("LOOP" anywhere in the first
// message: call add forever; "TRUNCATE": the final text turn stops with max_tokens). Tool results: "RESULT: " + their texts joined by " | ", "ERROR " before is_error ones.
function agentTurn(body: any): [any[], string] {
  const first = String(body.messages[0].content);
  const last = body.messages.at(-1).content;
  const results = Array.isArray(last) ? last.filter((b: any) => b.type === "tool_result") : [];
  const calls = first.includes("LOOP")
    ? [["add", '{"a":1,"b":1}']]
    : typeof last === "string" ? [...last.matchAll(/^CALL (\S+) (.*)$/gm)].map((m) => [m[1], m[2]]) : [];
  if (calls.length) {
    return [calls.map(([name, args]) => ({ type: "tool_use", id: `toolu_${crypto.randomUUID()}`, name, input: JSON.parse(args!) })), "tool_use"];
  }
  const text = results.length
    ? `RESULT: ${results.map((r: any) => (r.is_error ? "ERROR " : "") + r.content).join(" | ")}`
    : `no tool calls for: ${first}`;
  return [[{ type: "text", text }], first.includes("TRUNCATE") ? "max_tokens" : "end_turn"];
}

export function startFakeAnthropic() {
  const fake = { url: "", requests: [] as any[], delayMs: 0, inFlight: 0, maxInFlight: 0, stop: () => server.stop(true) };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // SDK 1.x sends the API key as "Authorization: Bearer <key>"; older clients use x-api-key.
      const key = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (!key || key === "bad-key") return error(401, "authentication_error", "invalid x-api-key");
      const { pathname } = new URL(req.url);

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
