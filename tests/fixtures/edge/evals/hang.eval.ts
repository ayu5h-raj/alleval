import { defineExperiment } from "alleval";

// Never finishes in test time: used to check that the MCP server kills its run children.
export default defineExperiment({
  dataset: "rows.jsonl",
  target: () => new Promise((r) => setTimeout(() => r("late"), 60_000)),
  passThreshold: 0,
  evaluators: [{ name: "any", check: () => true }],
});
