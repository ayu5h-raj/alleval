import { defineExperiment } from "alleval";
export default defineExperiment({
  dataset: "nope.jsonl",
  target: () => "x",
  passThreshold: 0.5,
  evaluators: [{ name: "e", check: () => true }],
});
