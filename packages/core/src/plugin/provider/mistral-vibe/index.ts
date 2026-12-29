import { define } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema, Stream } from "effect"
import { App } from "../../../app.js"
import { Environment } from "../../../environment/index.js"
import { Flag } from "../../../flag.js"
import { which } from "../../../util/which.js"
import type { PluginInternal } from "../../internal.js"
import { VibeAISDK } from "./aisdk.js"
import { VibeIntegration } from "./integration.js"
import { VibeProvider } from "./provider.js"
import { VibeSessionHooks } from "./session-hooks.js"
import { VibeEnv } from "./vibe/env.js"
import { VibeHome } from "./vibe/home.js"
import { VibeLogin } from "./vibe/login.js"
import { VibeProbe } from "./vibe/probe.js"
import { VibeSessions } from "./vibe/session.js"
import { VibeStatus } from "./vibe/status.js"

export const ID = "opencode.provider.mistral-vibe"

const Saved = Schema.Struct({
  vibeSessionId: Schema.String,
  userSeen: Schema.Number,
  replaced: Schema.Array(Schema.String),
  compacted: Schema.optionalKey(Schema.Boolean),
  totals: Schema.optionalKey(
    Schema.Struct({
      modelCalls: Schema.Number,
      prompt: Schema.Number,
      completion: Schema.Number,
      cached: Schema.Number,
      context: Schema.Number,
    }),
  ),
})
const savedKey = (sessionID: string) => `session:${sessionID}`

export const make = (
  options: { readonly spawn?: VibeSessions.Dependencies["spawn"]; readonly executable?: () => string | undefined } = {},
) =>
  define({
    id: ID,
    effect: Effect.fn("MistralVibe.Plugin")(function* (ctx) {
      // The agent socket is a Unix socket, and Vibe does not support Windows. Vibe also runs as a local program, so skip
      // it where opencode cannot start local processes.
      if (process.platform === "win32") return
      const environment = yield* Effect.serviceOption(Environment.Service)
      if (Option.isSome(environment) && !environment.value.local) return
      const flags = yield* Flag.Service
      if (!(yield* flags.enabled("mistral_vibe"))) return

      const global = yield* Global.Service
      const app = yield* App.Service
      const context = yield* Effect.context<never>()
      const run = Effect.runPromiseWith(context)
      const executable =
        options.executable ?? (() => process.env.OPENCODE_VIBE_PATH || which("vibe-app-server") || undefined)

      const env = async (input: {
        readonly apiKey?: string
        readonly maxOutputTokens?: number
        readonly timeouts?: VibeSessions.Timeouts
      }) => {
        const catalog = await run(VibeProvider.catalog(ctx))
        const home = await VibeHome.ensure(global.data)
        const apiKey = input.apiKey ?? (await run(VibeProvider.apiKey(ctx))) ?? process.env.MISTRAL_API_KEY
        await VibeHome.pin(home, apiKey === VibeEnv.ACCOUNT)
        return VibeEnv.make({
          home,
          apiKey,
          maxOutputTokens: input.maxOutputTokens,
          headerTimeoutSeconds: seconds(input.timeouts?.headerMs),
          chunkTimeoutSeconds: seconds(input.timeouts?.chunkMs),
          models: catalog.models.map((model) => ({
            name: model.vibeName ?? model.id,
            alias: model.id,
            autoCompactThreshold: VibeProvider.COMPACT_THRESHOLD,
          })),
          inherited: process.env,
        })
      }

      const sessions = VibeSessions.make({
        executable,
        env,
        cwd: ctx.location.directory,
        clientVersion: app.version,
        spawn: options.spawn,
        idleMs: minutes(process.env.OPENCODE_VIBE_IDLE_MINUTES),
        maxProcesses: positive(process.env.OPENCODE_VIBE_MAX_PROCESSES),
        store: {
          get: async (sessionID) =>
            Option.getOrUndefined(Schema.decodeUnknownOption(Saved)(await run(ctx.storage.get(savedKey(sessionID))))),
          set: (sessionID, saved) =>
            run(
              ctx.storage.set(savedKey(sessionID), {
                vibeSessionId: saved.vibeSessionId,
                userSeen: saved.userSeen,
                replaced: [...saved.replaced],
                ...(saved.totals ? { totals: { ...saved.totals } } : {}),
                ...(saved.compacted === undefined ? {} : { compacted: saved.compacted }),
              }),
            ),
          remove: (sessionID) => run(ctx.storage.remove(savedKey(sessionID))),
        },
      })
      yield* Effect.addFinalizer(() => Effect.promise(() => sessions.close()))

      const status = yield* VibeStatus.make({
        executable,
        probe: async (path) =>
          VibeProbe.run({
            executable: path,
            env: await env({}),
            cwd: ctx.location.directory,
            clientVersion: app.version,
            spawn: options.spawn,
          }),
      })

      yield* ctx.event
        .subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
            "session.created",
            "session.model.selected",
          ],
        })
        .pipe(
          Stream.runForEach((event) =>
            Effect.promise(async () => {
              if (event.type === "session.deleted") return sessions.remove(event.data.sessionID)
              if (event.type === "session.created" || event.type === "session.model.selected") {
                // A session that picks a Vibe model will probably send a message next: start its process now. Not
                // awaited (starting takes seconds and other sessions' events wait behind this one), and not for a
                // subagent, whose tools are not the chat's.
                const child = event.type === "session.created" && event.data.parentID !== undefined
                if (!child && event.data.model?.providerID === VibeProvider.ID)
                  void sessions.prewarm(event.data.sessionID).catch(() => undefined)
                return
              }
              return sessions.idle(event.data.sessionID)
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )

      yield* VibeProvider.register(ctx, status)
      yield* VibeIntegration.register(ctx, status, async () =>
        VibeLogin.start({
          executable: executable(),
          env: await env({ apiKey: VibeEnv.ACCOUNT }),
          cwd: ctx.location.directory,
          clientVersion: app.version,
          spawn: options.spawn,
        }),
      )
      yield* VibeAISDK.register(ctx, sessions)
      yield* VibeSessionHooks.register(ctx)
    }),
  } satisfies PluginInternal.InternalPlugin)

// Vibe cannot switch a timeout off, so `false` becomes a day. The stream idle timeout counts silence between chunks.
const NO_TIMEOUT_SECONDS = 86_400
function seconds(ms: number | false | undefined) {
  if (ms === undefined) return undefined
  return ms === false ? NO_TIMEOUT_SECONDS : Math.ceil(ms / 1000)
}

// `OPENCODE_VIBE_MAX_PROCESSES` and `OPENCODE_VIBE_IDLE_MINUTES`: a missing or invalid value keeps the default
function positive(value: string | undefined) {
  const parsed = Number(value)
  return value !== undefined && Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

function minutes(value: string | undefined) {
  const parsed = positive(value)
  return parsed === undefined ? undefined : parsed * 60_000
}

export const MistralVibePlugin = make()
