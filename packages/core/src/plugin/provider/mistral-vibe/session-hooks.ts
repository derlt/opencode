export * as VibeSessionHooks from "./session-hooks.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect } from "effect"
import { VibeKind } from "./language-model/request-kind.js"
import { VibeProvider } from "./provider.js"

export const register = Effect.fn("VibeSessionHooks.register")(function* (ctx: Context) {
  // Titles, summaries and compactions carry the chat's session ID too, so the language model needs the kind to keep
  // them out of the chat's Vibe session.
  yield* ctx.session.hook(
    "model.request",
    (event) =>
      Effect.sync(() => {
        event.headers[VibeKind.HEADER] = event.kind
      }),
    { providerID: VibeProvider.ID },
  )
  // Vibe already retries model calls. Replaying the whole step would also retry permanent errors such as a wrong key.
  yield* ctx.session.hook(
    "retry",
    (event) =>
      Effect.sync(() => {
        event.decision = { retry: false }
      }),
    { providerID: VibeProvider.ID },
  )
})
