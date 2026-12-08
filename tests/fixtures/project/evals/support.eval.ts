import { defineExperiment } from "alleval";
import { runAgent } from "../../agent.ts";

export default defineExperiment({
  dataset: "support.jsonl",
  target: (input) => runAgent(String(input)),
  passThreshold: 0.8,
  evaluators: [
    {
      name: "cites-order-id",
      check: ({ input, output }) => {
        const id = String(input).match(/\d{4}/)?.[0];
        return id ? output.includes(id) : null; // no order id in the question: skip
      },
    },
    {
      name: "refund-has-tool-call",
      check: ({ output, trace }) =>
        /refunded/i.test(output) ? trace.some((e) => e.type === "tool_call" && e.name === "refund") : true,
    },
  ],
});
