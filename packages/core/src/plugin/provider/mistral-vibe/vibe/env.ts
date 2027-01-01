export * as VibeEnv from "./env.js"

/**
 * Stands where an API key would for a Mistral account sign-in, whose tokens Vibe keeps itself. It reaches Vibe's
 * environment as the account sign-in flag, never as a key.
 */
export const ACCOUNT = "vibe-account"

/** Set only for account sign-in. An inherited one is dropped with the other `VIBE_*` variables. */
export const ACCOUNT_FLAG = "VIBE_CLI_OIDC_ENABLED"

export interface Options {
  /** The private VIBE_HOME opencode owns. */
  readonly home: string
  /** `MISTRAL_API_KEY` */
  readonly apiKey?: string
  /** `VIBE_API_TIMEOUT`: wait for the first output of a model call. Vibe retries after it. */
  readonly headerTimeoutSeconds?: number
  /** `VIBE_API_STREAM_IDLE_TIMEOUT`: silence between chunks once output began. Vibe retries after it. */
  readonly chunkTimeoutSeconds?: number
  readonly maxOutputTokens?: number
  /** `VIBE_MODELS`, one entry per model, so each keeps its own (raised) compaction threshold. */
  readonly models?: readonly { readonly name: string; readonly alias: string; readonly autoCompactThreshold: number }[]
  /** The shell's environment, before filtering. */
  readonly inherited: Readonly<Record<string, string | undefined>>
}

/**
 * Every inherited VIBE_* variable and MISTRAL_API_KEY is dropped, so the user's own Vibe setup cannot reach the child.
 * Then the provider sets its own (specs/v2/mistral-vibe-provider.md, "Environment values").
 */
export function make(options: Options): Record<string, string> {
  const kept = Object.entries(options.inherited).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !entry[0].startsWith("VIBE_") && entry[0] !== "MISTRAL_API_KEY",
  )
  return {
    ...Object.fromEntries(kept),
    VIBE_HOME: options.home,
    VIBE_ENABLE_TELEMETRY: "false",
    VIBE_ENABLE_MCP: "false",
    VIBE_ENABLE_CONNECTORS: "false",
    VIBE_ENABLE_SUBAGENTS: "false",
    VIBE_ENABLE_BACKGROUND_PROCESSES: "false",
    VIBE_INCLUDE_PROJECT_CONTEXT: "false",
    // Removes the user's skills from ~/.agents/skills and similar. The five built-in vibe:* skills stay.
    VIBE_DISABLED_SKILLS: JSON.stringify(["*"]),
    VIBE_SESSION_LOGGING__GENERATE_TITLES: "false",
    // Otherwise Vibe discards an answer cut at the output cap and asks again, after opencode already streamed it.
    VIBE_OUTPUT_LIMIT_RETRIES: "0",
    VIBE_AUTO_WORKTREE: "false",
    VIBE_ENABLE_PR_MONITORING: "false",
    VIBE_ENABLE_UPDATE_CHECKS: "false",
    VIBE_ENABLE_AUTO_UPDATE: "false",
    VIBE_ENABLE_NOTIFICATIONS: "false",
    VIBE_KEEP_AWAKE: "false",
    // Vibe refuses a key when account sign-in is on, so the two never mix in one process
    ...(options.apiKey === ACCOUNT
      ? { [ACCOUNT_FLAG]: "1" }
      : options.apiKey
        ? { MISTRAL_API_KEY: options.apiKey }
        : {}),
    ...(options.headerTimeoutSeconds === undefined ? {} : { VIBE_API_TIMEOUT: String(options.headerTimeoutSeconds) }),
    ...(options.chunkTimeoutSeconds === undefined
      ? {}
      : { VIBE_API_STREAM_IDLE_TIMEOUT: String(options.chunkTimeoutSeconds) }),
    ...(options.maxOutputTokens === undefined ? {} : { VIBE_AGENT_MAX_OUTPUT_TOKENS: String(options.maxOutputTokens) }),
    // An empty list is rejected by Vibe ("models: value_error"), which drops the variable and its warning hides the cause
    ...(options.models && options.models.length > 0
      ? {
          VIBE_MODELS: JSON.stringify(
            options.models.map((model) => ({
              name: model.name,
              alias: model.alias,
              provider: "mistral",
              auto_compact_threshold: model.autoCompactThreshold,
            })),
          ),
        }
      : {}),
  }
}
