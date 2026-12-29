export * as VibeStatus from "./status.js"

import { Effect, Semaphore, SubscriptionRef } from "effect"
import { VibeProbe } from "./probe.js"

export type State =
  | { readonly type: "checking" }
  | { readonly type: "missing" }
  | { readonly type: "failed"; readonly message: string }
  | { readonly type: "ready"; readonly probe: VibeProbe.Result }

export interface Interface {
  readonly state: SubscriptionRef.SubscriptionRef<State>
  /** `recent` accepts another Location's check of the same Vibe and key instead of starting a process for it. */
  readonly refresh: (recent?: boolean) => Effect.Effect<void>
}

export interface Checks {
  readonly executable: () => string | undefined
  readonly probe: (executable: string, recent: boolean) => Promise<VibeProbe.Result>
}

export const make = Effect.fn("VibeStatus.make")(function* (checks: Checks) {
  const state = yield* SubscriptionRef.make<State>({ type: "checking" })
  const lock = yield* Semaphore.make(1)

  // Serialized, so a reconnect checks again after startup instead of racing it
  const refresh = Effect.fn("VibeStatus.refresh")(function* (recent = false) {
    const executable = checks.executable()
    if (!executable) return yield* SubscriptionRef.set(state, { type: "missing" })
    const next = yield* Effect.tryPromise(() => checks.probe(executable, recent)).pipe(
      Effect.map((probe): State => ({ type: "ready", probe })),
      Effect.catch((error) =>
        Effect.logWarning("Mistral Vibe check failed", { cause: error.cause }).pipe(
          Effect.as<State>({
            type: "failed",
            message: error.cause instanceof Error ? error.cause.message : String(error.cause),
          }),
        ),
      ),
    )
    yield* SubscriptionRef.set(state, next)
  }, lock.withPermit)

  return { state, refresh } satisfies Interface
})
