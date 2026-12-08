import { defineExperiment } from "alleval";

// Row ids with a comma and a leading "-": --rows must pass them through untouched.
export default defineExperiment({
  dataset: "rows.jsonl",
  target: (input) => String(input),
  passThreshold: 0,
  evaluators: [{ name: "any", check: () => true }],
});
