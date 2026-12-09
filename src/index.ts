import type { Experiment } from "./types.ts";

export function defineExperiment(e: Experiment): Experiment {
  return e;
}

export type * from "./types.ts";
export { DEFAULT_JUDGE_MODEL } from "./types.ts";
export { mcpTarget, type McpTargetOptions } from "./mcp-target.ts";
