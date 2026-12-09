import { defineExperiment } from "alleval";
import { runAgent } from "../../agent.ts";

export default defineExperiment({
  dataset: "judged.jsonl",
  target: (input) => runAgent(String(input)),
  passThreshold: 0.5,
  evaluators: [
    { name: "helpful", judge: "Pass if the reply politely addresses the customer's request.",
      examples: [
        { output: "Happy to help, your order shipped.", expect: "pass" },
        { output: "FAKE_FAIL go away", expect: "fail" },
        { output: "Sure, one moment.", expect: "fail" },
        { output: "Thanks for waiting.", expect: "pass" },
      ],
    },
    { name: "short", check: ({ output }) => output.length < 200 },
  ],
});
