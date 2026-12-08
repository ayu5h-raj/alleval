import { defineExperiment } from "alleval";
import { runAgent } from "../../agent.ts";

export default defineExperiment({
  dataset: "judged.jsonl",
  target: (input) => runAgent(String(input)),
  passThreshold: 0.5,
  evaluators: [
    { name: "helpful", judge: "Pass if the reply politely addresses the customer's request." },
    { name: "short", check: ({ output }) => output.length < 200 },
  ],
});
