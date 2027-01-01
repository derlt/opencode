export * as VibeProbe from "./probe.js"

import { VibeProcess } from "./process.js"

/** The first Vibe this provider was written and tested against. Older ones differ in callbacks, tool path and login. */
export const MIN_VERSION = "3.2.0"

/**
 * The first Vibe whose `AgentConfig` takes `todoPlan`: off for a session whose turn nobody watches, which is every
 * session opencode starts. Older Vibe forbids an `agentConfig` key it does not know, so the field is not sent to them.
 */
export const TODO_PLAN_VERSION = "3.2.2"

export interface Model {
  readonly name: string
  readonly alias: string
  readonly displayName: string
  readonly contextWindow: number | undefined
  readonly efforts: readonly string[]
  readonly supportsImages: boolean
}

export interface Result {
  readonly version: string | undefined
  readonly models: readonly Model[]
}

export class UnsupportedVersion extends Error {
  constructor(readonly version: string | undefined) {
    super(
      `Mistral Vibe ${version ?? "(unknown version)"} is not supported. opencode needs Vibe ${MIN_VERSION} or later: run \`uv tool upgrade mistral-vibe\`.`,
    )
  }
}

/** Starts a process with no tools, reads its model list from `config/read` (before any session exists), and stops it. */
export async function run(options: Omit<VibeProcess.Options, "tools">): Promise<Result> {
  const vibe = await VibeProcess.start({ ...options, tools: [] })
  try {
    const reported = version(vibe)
    if (!supported(reported)) throw new UnsupportedVersion(reported)
    const read = await vibe.rpc.request("config/read", {})
    const config = (read.config ?? {}) as { models?: unknown }
    return {
      version: reported,
      models: Array.isArray(config.models) ? config.models.flatMap(toModel) : [],
    }
  } finally {
    await vibe.stop()
  }
}

/** What a started process reports: `serverInfo.version`, or the agent-socket handshake when it carries none. */
export function version(process: VibeProcess.Interface) {
  const server = process.info.serverInfo as { version?: unknown } | undefined
  return typeof server?.version === "string" ? server.version : process.vibeVersion
}

/** Compares dotted numeric versions; anything that is not numeric is unsupported. */
export function supported(version: string | undefined, minimum = MIN_VERSION) {
  if (!version) return false
  const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10))
  const have = parse(version)
  const need = parse(minimum)
  if (have.some(Number.isNaN)) return false
  for (let index = 0; index < need.length; index++) {
    const a = have[index] ?? 0
    const b = need[index] ?? 0
    if (a !== b) return a > b
  }
  return true
}

function toModel(value: unknown): Model[] {
  if (typeof value !== "object" || value === null) return []
  const model = Object.fromEntries(Object.entries(value))
  if (typeof model.alias !== "string" || typeof model.name !== "string") return []
  return [
    {
      name: model.name,
      alias: model.alias,
      displayName: typeof model.displayName === "string" ? model.displayName : model.alias,
      contextWindow: typeof model.maxContextLength === "number" ? model.maxContextLength : undefined,
      efforts: Array.isArray(model.thinkingLevels)
        ? model.thinkingLevels.filter((level) => typeof level === "string")
        : [],
      supportsImages: model.supportsImages === true,
    },
  ]
}
