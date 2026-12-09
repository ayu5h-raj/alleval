import { defineExperiment } from "alleval";

// Row "a,b" (input "x") alternates good/bad between calls: with trials > 1 it is flaky.
let calls = 0;
export default defineExperiment({
  dataset: "rows.jsonl",
  target: (input) => (input === "x" && calls++ % 2 ? "bad" : "good"),
  passThreshold: 0,
  evaluators: [{ name: "good", check: ({ output }) => output === "good" }],
});
