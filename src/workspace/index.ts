export { loadWorkspace, resolveWorkspaceText, type LoadWorkspaceOptions } from "./loader.js";
export {
  resolveConditionalSections,
  promptConditionsFor,
  ALL_PROMPT_CONDITIONS,
  PROMPT_CONDITION_KEYS,
  type PromptConditions,
  type PromptConditionKey,
} from "./conditions.js";
export { scanSkills } from "./skills.js";
export {
  renderSystemPrompt,
  renderSystemPromptWithSegments,
  renderSatelliteBlock,
  type SystemPromptSegment,
} from "./prompt.js";
export type {
  WorkspaceContent,
  SkillMeta,
  SkillIndex,
  SessionTypeConfig,
  SatelliteRuntimeInput,
} from "./types.js";
