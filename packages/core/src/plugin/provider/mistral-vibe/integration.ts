export * as VibeIntegration from "./integration.js"

import { Credential } from "@opencode/schema/credential"
import { Integration } from "@opencode/schema/integration"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Stream, SubscriptionRef } from "effect"
import type { IntegrationConnection } from "../../../integration/connection.js"
import { ProviderRefresh } from "../refresh.js"
import { VibeEnv } from "./vibe/env.js"
import type { VibeLogin } from "./vibe/login.js"
import { VibeProbe } from "./vibe/probe.js"
import type { VibeStatus } from "./vibe/status.js"
import { VibeProvider } from "./provider.js"

const accountMethodID = Integration.MethodID.make("account")

export const register = Effect.fn("VibeIntegration.register")(function* (
  ctx: Context,
  status: VibeStatus.Interface,
  signIn: () => Promise<VibeLogin.Attempt>,
) {
  yield* ctx.integration.transform((editor) => {
    editor.update(VibeProvider.ID, (integration) => {
      integration.name = "Mistral Vibe"
    })
    editor.method.update({ integrationID: VibeProvider.ID, method: { type: "env", names: ["MISTRAL_API_KEY"] } })
    editor.method.update({ integrationID: VibeProvider.ID, method: { type: "key", label: "Mistral API key" } })
    editor.method.update({
      integrationID: VibeProvider.ID,
      method: { id: accountMethodID, type: "oauth", label: "Mistral account (device code)" },
      authorize: () =>
        Effect.gen(function* () {
          // The process stays up until the sign-in settles or the attempt is dropped
          const attempt = yield* Effect.acquireRelease(Effect.tryPromise(signIn), (attempt) =>
            Effect.promise(attempt.close),
          )
          return {
            mode: "auto" as const,
            url: attempt.url,
            instructions: `Open ${attempt.verificationUri} on any device and enter code: ${attempt.userCode}`,
            ...(attempt.expiresAt ? { expiresAt: attempt.expiresAt } : {}),
            // Vibe keeps and refreshes the tokens. opencode stores only which method is connected.
            callback: Effect.tryPromise(attempt.completed).pipe(
              Effect.as(
                Credential.OAuth.make({
                  type: "oauth",
                  methodID: accountMethodID,
                  access: VibeEnv.ACCOUNT,
                  refresh: "",
                  expires: 0,
                }),
              ),
            ),
          }
        }),
    })
  })

  yield* SubscriptionRef.changes(status.state).pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        if (state.type === "checking") return
        const connection = yield* ctx.integration.connection.active(VibeProvider.ID)
        if (!connection) return
        yield* ctx.integration.connection.status({
          integrationID: VibeProvider.ID,
          connection,
          status: problem(state),
        })
      }),
    ),
    Effect.forkScoped,
  )

  // Check again when the user connects: they may have just installed or upgraded Vibe
  yield* ProviderRefresh.onSwitch(VibeProvider.ID, status.refresh())
})

function problem(state: VibeStatus.State): IntegrationConnection.Status | undefined {
  if (state.type === "missing")
    return {
      status: "needs_auth",
      message: "Vibe is not installed. Install it with `uv tool install mistral-vibe`.",
      url: "https://github.com/mistralai/mistral-vibe",
    }
  if (state.type === "failed") return { status: "needs_auth", message: state.message }
  if (state.type === "ready" && !VibeProbe.supported(state.probe.version))
    return { status: "needs_auth", message: new VibeProbe.UnsupportedVersion(state.probe.version).message }
  return undefined
}
