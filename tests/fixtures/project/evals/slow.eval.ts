import { defineExperiment } from "alleval";
import { runAgent } from "../../agent.ts";

// One row that outlives its timeout: used to exercise run_experiment's early "running" return.
export default defineExperiment({
  dataset: "slow.jsonl",
  target: (input) => runAgent(String(input)),
  passThreshold: 0,
  timeoutMs: 2500,
  evaluators: [{ name: "any", check: () => true }],
});
