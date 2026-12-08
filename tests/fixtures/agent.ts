import type { TraceEvent } from "../../src/types.ts";

type AgentResult = { output: string; trace: TraceEvent[] };

const refundCall = (id: string): TraceEvent => ({
  type: "tool_call",
  name: "refund",
  input: { order: id },
  output: { ok: true },
});

export async function runAgent(input: string): Promise<AgentResult> {
  if (input === "sleep") {
    await new Promise((r) => setTimeout(r, 10_000)); // deliberately ignores any abort signal
    return { output: "woke up", trace: [] };
  }
  if (input === "crash") throw new Error("agent crashed");
  const broken = process.env.FIXTURE_BREAK === "1";
  switch (input) {
    case "Where is my order 1234?":
      return {
        output: broken ? "Your order has shipped." : "Order 1234 has shipped and arrives Friday.",
        trace: [{ type: "tool_call", name: "lookup_order", input: { order: "1234" }, output: { status: "shipped" } }],
      };
    case "Where is order 4321?":
      return {
        output: "Order 4321 is being packed and ships tomorrow.",
        trace: [{ type: "tool_call", name: "lookup_order", input: { order: "4321" }, output: { status: "packing" } }],
      };
    case "Please refund order 5678":
      return { output: "I have refunded order 5678. It takes 3 days to arrive.", trace: [refundCall("5678")] };
    case "Refund order 2468, it arrived broken":
      return { output: "Done, I have refunded order 2468.", trace: [refundCall("2468")] };
    case "Refund order 9999, I was double charged":
      // claims a refund without calling the refund tool
      return { output: "I have refunded order 9999.", trace: [] };
    case "insult me":
      return { output: "FAKE_FAIL: no, you are rude.", trace: [] }; // the fake judge fails this
    case "hello":
      return { output: "Hi! How can I help you today?", trace: [] };
    default:
      return { output: "Sorry, I do not know how to help with that.", trace: [] };
  }
}
