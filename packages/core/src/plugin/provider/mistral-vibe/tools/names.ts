export * as VibeToolNames from "./names.js"

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"

export const NAMESPACE = "opencode"

/**
 * Direct tool names Vibe reserves for its own built-ins. Declaring one fails `session/start` with "conflicts with a
 * built-in tool" (harness/core `resolved/mod.rs`, `assembly.rs`, `file_system/mod.rs`).
 * `skill` is only reserved while Vibe's skills are on, which they are: the five built-in ones cannot be removed.
 */
const RESERVED: ReadonlySet<string> = new Set([
  "read_file",
  "write_file",
  "edit",
  "bash",
  "sleep",
  "wait",
  "skill",
  "run_typescript",
  "search_tool_functions",
])

// What the model is told. The history opencode keeps always uses opencode's own name.
const RENAMES: Readonly<Record<string, string>> = { edit: "edit_file", bash: "shell", skill: "load_skill" }

/** The name Vibe and the model see for an opencode tool. */
export function exposed(name: string) {
  const renamed = RENAMES[name] ?? name
  // A name that is not a valid identifier, or is still reserved, gets a stable prefix so it can never collide.
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(renamed) && !RESERVED.has(renamed)) return renamed
  const safe = renamed.replace(/[^A-Za-z0-9_]/g, "_")
  return `oc_${safe}`.slice(0, 64)
}

/** opencode's tool for a `tools/call` name (`opencode.<exposed>`). Undefined for a tool opencode no longer offers. */
export function original(callName: string, tools: readonly LanguageModelV3FunctionTool[]) {
  if (!callName.startsWith(`${NAMESPACE}.`)) return undefined
  const name = callName.slice(NAMESPACE.length + 1)
  return tools.find((tool) => exposed(tool.name) === name)?.name
}

export function isOpencodeTitle(title: string) {
  return title.startsWith(`${NAMESPACE}.`)
}
