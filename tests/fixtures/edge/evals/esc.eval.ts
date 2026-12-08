import { defineExperiment } from "alleval";

// A failing reason with Markdown-significant characters, for the --report escaping test.
export default defineExperiment({
  dataset: "rows.jsonl",
  target: (input) => String(input),
  passThreshold: 0,
  evaluators: [{ name: "a|b", check: () => ({ score: 0, reason: "x | y <z>" }) }],
});
