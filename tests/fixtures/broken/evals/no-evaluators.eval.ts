import { defineExperiment } from "alleval";
export default defineExperiment({ dataset: "ok.jsonl", target: () => "x", passThreshold: 0.5, evaluators: [] });
