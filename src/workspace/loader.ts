import { readFile } from "node:fs/promises";
import path from "node:path";
import { isNodeError, type WorkspaceContent, type SessionTypeConfig } from "./types.js";
import { scanSkills } from "./skills.js";
import {
  ALL_PROMPT_CONDITIONS,
  resolveConditionalSections,
  type PromptConditions,
} from "./conditions.js";

/** Where conditional-section problems are reported (a structured logger's `warn`). */
export interface WorkspaceLoadLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface LoadWorkspaceOptions {
  /**
   * Capability conditions for this session's provider (ARCHITECTURE.md §9a
   * "Conditional sections"). Absent = every condition true.
   */
  conditions?: PromptConditions;
  /** Receives each distinct conditional-section problem once per process. */
  logger?: WorkspaceLoadLogger;
}

/** Problems already logged, so a broken marker warns once, not every session. */
const reportedConditionIssues = new Set<string>();

/**
 * Resolve the conditional sections of one workspace prompt text, logging each
 * distinct problem once per process. Shared by the loader and the readers of
 * workspace text later in a session (`load_skill`, routed tail files).
 */
export function resolveWorkspaceText(
  text: string,
  options: { conditions?: PromptConditions; logger?: WorkspaceLoadLogger; workspaceRoot: string; source: string },
): string {
  return resolveConditionalSections(text, options.conditions ?? ALL_PROMPT_CONDITIONS, (issue) => {
    const key = `${options.workspaceRoot}\0${options.source}\0${issue}`;
    if (reportedConditionIssues.has(key)) return;
    reportedConditionIssues.add(key);
    const fields = { workspaceRoot: options.workspaceRoot, file: options.source, issue };
    if (options.logger) options.logger.warn("workspace_condition_marker_invalid", fields);
    else console.warn(`[workspace] Conditional section problem in ${options.source}: ${issue}`);
  });
}

/**
 * Default workspace files loaded into the system prompt.
 * TAIL.md is handled separately (it goes in the satellite block, not the system prompt).
 */
const DEFAULT_WORKSPACE_FILES = ["AGENTS.md", "SOUL.md", "TOOLS.md"];

/** Default tail instructions filename. */
const DEFAULT_TAIL_FILE = "TAIL.md";

/**
 * Load workspace content from disk.
 *
 * Reads workspace files, tail instructions, and scans skills.
 * Files that don't exist are silently skipped. Read errors other than
 * ENOENT are logged and the file is skipped. Every file, the tail and each
 * inlined skill body has its capability-conditional sections resolved against
 * `options.conditions` (ARCHITECTURE.md §9a "Conditional sections").
 *
 * @param workspaceRoot Absolute path to the workspace root directory.
 * @param sessionType Optional session type config for file/skill filtering.
 * @param options Conditions for this session's provider + where marker problems are logged.
 * @returns Loaded workspace content.
 */
export async function loadWorkspace(
  workspaceRoot: string,
  sessionType?: SessionTypeConfig,
  options: LoadWorkspaceOptions = {},
): Promise<WorkspaceContent> {
  const resolve = (text: string, source: string) =>
    resolveWorkspaceText(text, { ...options, workspaceRoot, source });
  const fileNames = sessionType?.workspace_files ?? DEFAULT_WORKSPACE_FILES;
  const files = new Map<string, string>();

  await Promise.all(
    fileNames.map(async (filename) => {
      const resolved = resolveWorkspacePath(workspaceRoot, filename);
      if (resolved === null) return;
      const content = await readFileSafe(resolved);
      if (content !== null) {
        files.set(filename, resolve(content, filename));
      }
    }),
  );

  // Load tail file
  let tailContent: string | null = null;
  if (sessionType?.tail_file === null) {
    // Explicitly suppressed
    tailContent = null;
  } else {
    const tailFilename = sessionType?.tail_file ?? DEFAULT_TAIL_FILE;
    const resolvedTail = resolveWorkspacePath(workspaceRoot, tailFilename);
    tailContent = resolvedTail !== null ? await readFileSafe(resolvedTail) : null;
    if (tailContent !== null) tailContent = resolve(tailContent, tailFilename);
  }

  // Scan skills; inlined (always_loaded) bodies enter the system prompt, so they
  // resolve here too. Listed bodies resolve when load_skill reads them.
  const skillFilter = sessionType?.skills ?? "all";
  const skills = await scanSkills(workspaceRoot, skillFilter);
  for (const skill of skills.inlined) {
    if (skill.content !== undefined) skill.content = resolve(skill.content, skill.path);
  }

  return { files, tailContent, skills, ...(options.conditions ? { conditions: options.conditions } : {}) };
}

/**
 * Resolve a filename relative to the workspace root, returning null if the
 * resolved path escapes the workspace root (path traversal protection).
 */
function resolveWorkspacePath(workspaceRoot: string, filename: string): string | null {
  const resolved = path.resolve(workspaceRoot, filename);
  if (!resolved.startsWith(path.resolve(workspaceRoot) + path.sep) && resolved !== path.resolve(workspaceRoot)) {
    console.warn(`[workspace] Path traversal blocked: ${filename} resolves outside workspace root`);
    return null;
  }
  return resolved;
}

/**
 * Read a file, returning null if it does not exist.
 * Logs a warning for unexpected errors (permissions, I/O, etc.) and returns null.
 */
async function readFileSafe(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf-8");
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return null;
    }
    console.warn(`[workspace] Failed to read file: ${filePath}`, isNodeError(err) ? err.code : err);
    return null;
  }
}

