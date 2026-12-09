// mcpTarget: Claude drives an MCP server's tools. A plain function target, so checks, judges, baselines and CI apply unchanged.
import type Anthropic from "@anthropic-ai/sdk";
import { Client, StreamableHTTPClientTransport, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { getClient } from "./judge.ts";
import type { TargetContext, TraceEvent } from "./types.ts";

export interface McpTargetOptions {
  // stdio: relative paths resolve against the process cwd (the directory alleval runs in), unless `cwd` is set.
  // `env` is merged over the full process.env, not a replacement for it.
  server: { command: string; args?: string[]; env?: Record<string, string>; cwd?: string } | { url: string; headers?: Record<string, string> };
  model?: string; // default claude-sonnet-5-5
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

async function callTool(mcp: Client, name: string, use: Anthropic.ToolUseBlock, signal: AbortSignal) {
  const start = performance.now();
  let text: string;
  let isError: boolean;
  try {
    const r = await mcp.callTool({ name, arguments: use.input as Record<string, unknown> }, { signal });
    [text, isError] = [flatten(r), r.isError === true];
  } catch (e) {
    // Protocol failures (unknown tool, bad args, server crash) go back to the model as tool errors too.
    [text, isError] = [e instanceof Error ? e.message : String(e), true];
  }
  const event: TraceEvent = { type: "tool_call", name, input: use.input, ...(isError ? { error: text } : { output: text }), ms: Math.round(performance.now() - start) };
  const block: Anthropic.ToolResultBlockParam = { type: "tool_result", tool_use_id: use.id, content: text, ...(isError && { is_error: true }) };
  return { event, block };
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
    try {
      await mcp.connect(transport, { signal });
      const names = new Map<string, string>(); // safe name sent to Claude -> original MCP name
      const tools: Anthropic.Tool[] = (await mcp.listTools(undefined, { signal })).tools.map((t) => {
        names.set(safeName(t.name), t.name);
        return { name: safeName(t.name), description: t.description, input_schema: t.inputSchema as Anthropic.Tool.InputSchema };
      });
      const messages: Anthropic.MessageParam[] = [{ role: "user", content: typeof input === "string" ? input : JSON.stringify(input) }];
      const trace: TraceEvent[] = [];
      // A thrown error carries the trace so far; runTarget keeps it on the failed row.
      const fail = (message: string) => Object.assign(new Error(message), { trace });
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
        const results = await Promise.all(uses.map((u) => callTool(mcp, names.get(u.name) ?? u.name, u, signal)));
        trace.push(...results.map((r) => r.event));
        // All results of one turn in ONE user message, or the model learns to stop calling tools in parallel.
        messages.push({ role: "user", content: results.map((r) => r.block) });
      }
      throw fail(`maxTurns (${maxTurns}) reached: the model was still calling tools`);
    } finally {
      // Every await above takes `signal`, so an abort (row timeout) lands here and the server is always closed.
      // HTTP: end the server-side session first (stdio isolation comes from the process exiting).
      if ("terminateSession" in transport) await transport.terminateSession().catch(() => {});
      await mcp.close().catch(() => {});
    }
  };
}
