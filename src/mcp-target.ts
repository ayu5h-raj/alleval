// mcpTarget: Claude (or an "openai:<model>") drives an MCP server's tools. A plain function target, so checks, judges, baselines and CI apply unchanged.
import type Anthropic from "@anthropic-ai/sdk";
import { Client, StreamableHTTPClientTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { getClient, OPENAI, openaiFetch } from "./judge.ts";
import type { TargetContext, TraceEvent } from "./types.ts";

export interface McpTargetOptions {
  // stdio: relative paths resolve against the process cwd (the directory alleval runs in), unless `cwd` is set.
  // `env` is merged over the full process.env, not a replacement for it.
  server: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string } | { url: string; headers?: Record<string, string> };
  model?: string; // default claude-sonnet-5-5; "openai:<model>" for OpenAI-compatible APIs (OPENAI_BASE_URL, OPENAI_API_KEY)
  system?: string;
  maxTurns?: number; // model calls per row, default 10; exceeding it fails the row
}

// Text resources inline, resource links as their uri, binary summarized ("[image]"): the trace and the model see the same thing.
const flatten = (r: CallToolResult) =>
  r.content
    .map((c) =>
      c.type === "text" ? c.text : c.type === "resource" && "text" in c.resource ? c.resource.text : c.type === "resource_link" ? c.uri : `[${c.type}]`,
    )
    .join("\n") ||
  (r.structuredContent !== undefined ? JSON.stringify(r.structuredContent) : "");

// Claude requires tool names matching ^[a-zA-Z0-9_-]{1,128}$; MCP allows more (e.g. dots).
const safeName = (name: string) => name.replace(/[^\w-]/g, "_").slice(0, 128);
// Stop reasons a finished (or tool-calling) turn can have; anything else (max_tokens, refusal, ...) fails the row.
const OK_STOPS: unknown[] = ["end_turn", "tool_use", "stop_sequence"];

// OpenAI tool arguments arrive as a JSON string; invalid JSON fails in callTool and goes back to the model as a tool error.
const parseArgs = (s: string): unknown => {
  try {
    return JSON.parse(s || "{}");
  } catch {
    return s;
  }
};

async function callTool(mcp: Client, name: string, input: unknown, signal: AbortSignal) {
  const start = performance.now();
  let text: string;
  let isError: boolean;
  try {
    const r = await mcp.callTool({ name, arguments: input as Record<string, unknown> }, { signal });
    [text, isError] = [flatten(r), r.isError === true];
  } catch (e) {
    // Protocol failures (unknown tool, bad args, server crash) go back to the model as tool errors too.
    [text, isError] = [e instanceof Error ? e.message : String(e), true];
  }
  const event: TraceEvent = { type: "tool_call", name, input, ...(isError ? { error: text } : { output: text }), ms: Math.round(performance.now() - start) };
  return { event, text, isError };
}

// Manual loop rather than the SDK tool runner: its max_iterations stops silently and its mcpTool helper
// passes images through / throws on audio, where we need a row error and text-only results.
export function mcpTarget(opts: McpTargetOptions) {
  // Sonnet: the everyday tool-use model; cheaper than Opus for running every row of every eval.
  const { server, model = "claude-sonnet-5-5", system, maxTurns = 10 } = opts;
  return async (input: unknown, { signal }: TargetContext): Promise<{ output: string; trace: TraceEvent[] }> => {
    signal.throwIfAborted();
    // One connection (and stdio process) per row: stdio server state cannot leak between rows.
    const mcp = new Client({ name: "alleval", version: "0" });
    const transport =
      "url" in server
        ? new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } })
        : new StdioClientTransport({ ...server, env: { ...(process.env as Record<string, string>), ...server.env } });
    const trace: TraceEvent[] = [];
    try {
      await mcp.connect(transport, { signal });
      const names = new Map<string, string>(); // safe name sent to Claude -> original MCP name
      const listed = (await mcp.listTools(undefined, { signal })).tools.map((t) => {
        names.set(safeName(t.name), t.name);
        return { name: safeName(t.name), description: t.description, schema: t.inputSchema };
      });
      const prompt = typeof input === "string" ? input : JSON.stringify(input);
      // Runs one turn's tool calls together; trace events land in call order.
      const runTools = async (calls: { name: string; input: unknown }[]) => {
        const results = await Promise.all(calls.map((c) => callTool(mcp, names.get(c.name) ?? c.name, c.input, signal)));
        trace.push(...results.map((r) => r.event));
        return results;
      };
      // A thrown error carries the trace so far; runTarget keeps it on the failed row.
      const fail = (message: string) => Object.assign(new Error(message), { trace });

      if (model.startsWith(OPENAI)) {
        const tools = listed.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.schema } }));
        const messages: any[] = [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: prompt }];
        for (let turn = 0; turn < maxTurns; turn++) {
          const c = (await openaiFetch("/chat/completions", { model: model.slice(OPENAI.length), tools, messages }, signal)).choices?.[0];
          const msg = c?.message ?? { role: "assistant", content: null };
          messages.push(msg); // unchanged, so provider-specific fields (e.g. reasoning signatures) go back too
          const text: string = msg.content ?? "";
          if (text) trace.push({ type: "message", role: "assistant", text });
          // Truncated tool_calls may be incomplete: fail before running any.
          if (c?.finish_reason === "length") throw fail("model stopped with finish_reason length: the answer was truncated");
          // tool_calls decide, not finish_reason: some servers (e.g. Ollama) report "stop" on tool-calling turns.
          if (!msg.tool_calls?.length) {
            if (c?.finish_reason === "stop" && !msg.refusal) return { output: text, trace };
            const why = msg.refusal ? `: the model refused (${msg.refusal})` : "";
            throw fail(`model stopped with finish_reason ${c?.finish_reason}${why}`);
          }
          const calls: { id: string; function: { name: string; arguments: string } }[] = msg.tool_calls;
          const results = await runTools(calls.map((tc) => ({ name: tc.function.name, input: parseArgs(tc.function.arguments) })));
          // No is_error field in this API: errors are marked in the content.
          messages.push(...results.map((r, i) => ({ role: "tool", tool_call_id: calls[i]!.id, content: r.isError ? `ERROR: ${r.text}` : r.text })));
        }
        throw fail(`maxTurns (${maxTurns}) reached: the model was still calling tools`);
      }

      const tools: Anthropic.Tool[] = listed.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema as Anthropic.Tool.InputSchema }));
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: prompt }];
      for (let turn = 0; turn < maxTurns; turn++) {
        // ponytail: fixed effort, no fallbacks (a fallback would silently swap the model under test); add options when a user needs them.
        const res = await getClient().messages.create(
          { model, max_tokens: 16_000, output_config: { effort: "medium" }, ...(system && { system }), tools, messages },
          { signal },
        );
        // Full content (thinking blocks included) goes back unchanged, as the API requires.
        messages.push({ role: "assistant", content: res.content });
        const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
        if (text) trace.push({ type: "message", role: "assistant", text });
        if (!OK_STOPS.includes(res.stop_reason)) {
          const why = res.stop_reason === "max_tokens" ? ": the answer was truncated" : res.stop_reason === "refusal" ? `: the model refused (${res.stop_details?.category ?? "no category"})` : "";
          throw fail(`model stopped with stop_reason ${res.stop_reason}${why}`);
        }
        if (res.stop_reason !== "tool_use") return { output: text, trace };
        const uses = res.content.filter((b) => b.type === "tool_use");
        const results = await runTools(uses);
        // All results of one turn in ONE user message, or the model learns to stop calling tools in parallel.
        messages.push({
          role: "user",
          content: results.map((r, i) => ({ type: "tool_result", tool_use_id: uses[i]!.id, content: r.text, ...(r.isError && { is_error: true }) })),
        });
      }
      throw fail(`maxTurns (${maxTurns}) reached: the model was still calling tools`);
    } catch (e) {
      // Any error (API 400, timeout, network) carries the trace so far; runTarget keeps it on the failed row.
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { trace });
    } finally {
      // Every await above takes `signal`, so an abort (row timeout) lands here and the server is always closed.
      // HTTP: end the server-side session first (stdio isolation comes from the process exiting).
      if ("terminateSession" in transport) await transport.terminateSession().catch(() => {});
      await mcp.close().catch(() => {});
    }
  };
}
