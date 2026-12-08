import { defineExperiment } from "alleval";
export default defineExperiment({
  dataset: "bad-dataset.jsonl",
  target: () => "x",
  passThreshold: 0.5,
  evaluators: [{ name: "e", check: () => true }],
});
