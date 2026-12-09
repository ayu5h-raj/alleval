import { defineExperiment, mcpTarget } from "alleval";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// expected_output: { tool, args, error? } - the call the agent should make and the error it should surface.
type Want = { tool?: string; args?: unknown; error?: string } | undefined;

export default defineExperiment({
  dataset: "orders.jsonl",
  // Relative server path: resolved against the cwd alleval runs in (the repo root in tests).
  target: mcpTarget({ server: { command: process.execPath, args: ["tests/fixtures/mcp-server.ts"] }, system: "You are an order support agent." }),
  passThreshold: 0.8,
  evaluators: [
    {
      name: "right-tool-and-args",
      check: ({ trace, expected_output }) => {
        const want = expected_output as Want;
        if (!want?.tool) return null;
        return trace.some((e) => e.type === "tool_call" && e.name === want.tool && same(e.input, want.args));
      },
    },
    {
      name: "error-surfaced",
      check: ({ trace, output, expected_output }) => {
        const want = expected_output as Want;
        if (!want?.error) return null;
        return trace.some((e) => e.type === "tool_call" && e.error === want.error) && output.includes(want.error);
      },
    },
    { name: "answers-from-tools", judge: "Pass if the output reports what the tool calls in the trace returned, without inventing facts." },
  ],
});
