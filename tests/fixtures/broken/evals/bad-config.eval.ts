import { defineExperiment } from "alleval";
export default defineExperiment({
  dataset: "ok.jsonl",
  target: () => "x",
  passThreshold: 1.5,
  trials: 0,
  evaluators: [
    { name: "dup", check: () => true },
    { name: "dup", check: () => true, weight: 0 },
    { name: "both", check: () => true, judge: "rubric" } as never,
    { name: "neither" } as never,
  ],
});
