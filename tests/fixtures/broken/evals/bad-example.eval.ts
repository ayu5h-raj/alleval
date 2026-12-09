import { defineExperiment } from "alleval";
export default defineExperiment({
  dataset: "ok.jsonl",
  target: () => "x",
  passThreshold: 0.5,
  evaluators: [{ name: "j", judge: "rubric", examples: [{ output: 1, expect: "maybe" }] } as any],
});
