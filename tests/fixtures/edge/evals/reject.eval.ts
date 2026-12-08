import { defineExperiment } from "alleval";

// The target leaves a floating rejected promise: the CLI must mark the run crashed and exit 2.
export default defineExperiment({
  dataset: "rows.jsonl",
  target: () => {
    void Promise.reject(new Error("unhandled boom"));
    return new Promise((r) => setTimeout(() => r("ok"), 500));
  },
  passThreshold: 0,
  evaluators: [{ name: "any", check: () => true }],
});
