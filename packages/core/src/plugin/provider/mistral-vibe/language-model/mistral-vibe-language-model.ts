export * as MistralVibeLanguageModel from "./mistral-vibe-language-model.js"

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider"
import { Provider } from "@opencode/schema/provider"
import type { VibeSessions } from "../vibe/session.js"
import { VibeKind } from "./request-kind.js"

export interface Dependencies {
  readonly run: (request: VibeSessions.Request, signal: AbortSignal) => Promise<void>
  readonly utility: (request: VibeSessions.UtilityRequest, signal: AbortSignal) => Promise<void>
}

export class Model implements LanguageModelV3 {
  readonly specificationVersion = "v3"
  readonly provider = Provider.ID.mistralVibe
  readonly supportedUrls = {}

  constructor(
    readonly modelId: string,
    readonly dependencies: Dependencies,
    readonly apiKey?: string,
    readonly timeouts: VibeSessions.Timeouts = {},
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("Mistral Vibe models only support streaming")
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const sessionID = options.headers?.[VibeKind.SESSION_HEADER]
    const kind = options.headers?.[VibeKind.HEADER]
    // Titles, summaries and compactions carry the chat's session ID, but must never touch the chat's Vibe session
    const standalone = !sessionID || (kind !== undefined && kind !== "primary")
    const abort = new AbortController()
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal
    const tools =
      options.toolChoice?.type === "none"
        ? []
        : (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function")
    const effort = options.providerOptions?.[Provider.ID.mistralVibe]?.effort
    let cancelled = false
    let task: Promise<void>
    const stream = new ReadableStream({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const emit = (part: LanguageModelV3StreamPart) => {
          if (!cancelled) controller.enqueue(part)
        }
        task = (
          standalone
            ? this.dependencies.utility(
                {
                  model: this.modelId,
                  effort: typeof effort === "string" ? effort : undefined,
                  apiKey: this.apiKey,
                  timeouts: this.timeouts,
                  prompt: options.prompt,
                  emit,
                },
                signal,
              )
            : this.dependencies.run(
                {
                  sessionID,
                  model: this.modelId,
                  effort: typeof effort === "string" ? effort : undefined,
                  maxOutputTokens: options.maxOutputTokens,
                  apiKey: this.apiKey,
                  timeouts: this.timeouts,
                  prompt: options.prompt,
                  tools,
                  emit,
                },
                signal,
              )
        ).then(
          () => {
            if (!cancelled) controller.close()
          },
          (error) => {
            if (!cancelled) controller.error(error)
          },
        )
      },
      cancel: () => {
        cancelled = true
        abort.abort()
        return task
      },
    })
    return { stream }
  }
}
