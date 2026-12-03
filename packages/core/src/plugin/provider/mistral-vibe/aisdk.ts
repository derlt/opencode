export * as VibeAISDK from "./aisdk.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { MistralVibeLanguageModel } from "./language-model/mistral-vibe-language-model.js"
import { Provider } from "../../../provider.js"
import { VibeProvider } from "./provider.js"
import type { VibeSessions } from "./vibe/session.js"

export const register = Effect.fn("VibeAISDK.register")(function* (ctx: Context, sessions: VibeSessions.Interface) {
  yield* ctx.aisdk.hook(
    "sdk",
    (evt) =>
      Effect.sync(() => {
        if (evt.package !== VibeProvider.PACKAGE) return
        // opencode spreads the connection's settings into options
        const key = typeof evt.options.apiKey === "string" ? evt.options.apiKey : undefined
        const dependencies: MistralVibeLanguageModel.Dependencies = {
          run: (request, signal) => sessions.run(request, signal),
          utility: (request, signal) => sessions.utility(request, signal),
        }
        const timeouts = requestTimeouts(evt.options)
        evt.sdk = {
          languageModel: (modelID: string) =>
            new MistralVibeLanguageModel.Model(modelID, dependencies, key, timeouts),
        }
      }),
    { providerID: VibeProvider.ID },
  )
})

/**
 * Vibe makes its own requests, so opencode's fetch timeouts never apply: they are handed to Vibe instead. The header
 * timeout has its own default here, because Vibe retries a call that stalls.
 */
export function requestTimeouts(options: Readonly<Record<string, unknown>>): VibeSessions.Timeouts {
  return {
    headerMs: Provider.timeout(options.headerTimeout) ?? VibeProvider.HEADER_TIMEOUT_MS,
    chunkMs: Provider.timeouts(options).chunkTimeout,
  }
}
