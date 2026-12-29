import { define } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema, Stream } from "effect"
import { stat } from "node:fs/promises"
import { App } from "../../../app.js"
import { Environment } from "../../../environment/index.js"
import { Flag } from "../../../flag.js"
import { LocationServiceMap } from "../../../location-service-map.js"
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
  anchor: Schema.optionalKey(Schema.String),
  calls: Schema.optionalKey(Schema.Array(Schema.String)),
  replaced: Schema.Array(Schema.String),
  compacted: Schema.optionalKey(Schema.Boolean),
  used: Schema.optionalKey(Schema.Number),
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
const SAVED_PREFIX = "session:"
const savedKey = (sessionID: string) => `${SAVED_PREFIX}${sessionID}`

/** How old a check of Vibe may be for a Location that starts: its model list is saved and changes rarely. */
const RECENT_CHECK_MS = 60 * 60_000
/** The same for a new connection, which every loaded Location answers with a check of its own. */
const SAME_CHECK_MS = 10_000

export const make = (
  options: { readonly spawn?: VibeSessions.Dependencies["spawn"]; readonly executable?: () => string | undefined } = {},
) => {
  // Every Location makes its own instance of the plugin. They share the processes and the check of Vibe itself, which
  // costs a process too.
  const shared = VibeSessions.shared()
  let checked: { readonly key: string; readonly at: number; readonly result: Promise<VibeProbe.Result> } | undefined

  return define({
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
        shared,
        log: (level, message, details) =>
          void run((level === "warning" ? Effect.logWarning : Effect.logInfo)(message, details)),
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
                ...(saved.anchor === undefined ? {} : { anchor: saved.anchor }),
                ...(saved.calls === undefined ? {} : { calls: [...saved.calls] }),
                ...(saved.totals ? { totals: { ...saved.totals } } : {}),
                ...(saved.compacted === undefined ? {} : { compacted: saved.compacted }),
                ...(saved.used === undefined ? {} : { used: saved.used }),
              }),
            ),
          remove: (sessionID) => run(ctx.storage.remove(savedKey(sessionID))),
          list: async () => {
            const found: { sessionID: string; saved: VibeSessions.Saved }[] = []
            let after: string | undefined
            do {
              const page = await run(ctx.storage.scan({ prefix: SAVED_PREFIX, ...(after ? { after } : {}) }))
              for (const entry of page.entries) {
                const saved = Option.getOrUndefined(Schema.decodeUnknownOption(Saved)(entry.value))
                if (saved) found.push({ sessionID: entry.key.slice(SAVED_PREFIX.length), saved })
              }
              after = page.next
            } while (after)
            return found
          },
        },
      })
      yield* Effect.addFinalizer(() => Effect.promise(() => sessions.close()))

      const status = yield* VibeStatus.make({
        executable,
        probe: async (path, recent) => {
          const values = await env({})
          const installed = await stat(path).catch(() => undefined)
          const key = JSON.stringify([
            path,
            installed?.mtimeMs,
            values.VIBE_HOME,
            values.MISTRAL_API_KEY,
            values[VibeEnv.ACCOUNT_FLAG],
          ])
          const age = checked?.key === key ? Date.now() - checked.at : Infinity
          if (checked && age < (recent ? RECENT_CHECK_MS : SAME_CHECK_MS)) return checked.result
          const result = VibeProbe.run({
            executable: path,
            env: values,
            cwd: ctx.location.directory,
            clientVersion: app.version,
            spawn: options.spawn,
          })
          const check = { key, at: Date.now(), result }
          checked = check
          // The next check starts over after a failure
          result.catch(() => {
            if (checked === check) checked = undefined
          })
          return result
        },
      })

      yield* ctx.event
        .subscribe({
          types: [
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.deleted",
            "session.archived",
            "session.moved",
            "session.created",
            "session.model.selected",
          ],
        })
        .pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              const sessionID = event.data.sessionID
              // Nothing here is awaited: stopping, deleting and starting take seconds, and other sessions' events wait
              // behind this one. The work for one session keeps its order in the session's own queue. A failure must not
              // end the subscription either, or no process would be stopped again.
              const start = (task: Promise<void>) =>
                void task.catch((cause: unknown) =>
                  run(Effect.logWarning("Mistral Vibe session event failed", { type: event.type, sessionID, cause })),
                )
              if (event.type === "session.deleted") return start(sessions.remove(sessionID))
              if (event.type === "session.archived") return start(sessions.release(sessionID))
              if (event.type === "session.moved") {
                // It reaches both Locations, and the destination may already be running the session
                if (LocationServiceMap.equal(event.data.location, ctx.location)) return
                return start(sessions.release(sessionID))
              }
              if (event.type === "session.created" || event.type === "session.model.selected") {
                // A session that picks a Vibe model will probably send a message next: start its process now. Not for a
                // subagent, whose tools are not the chat's.
                const child = event.type === "session.created" && event.data.parentID !== undefined
                if (!child && event.data.model?.providerID === VibeProvider.ID) start(sessions.prewarm(sessionID))
                return
              }
              return start(sessions.idle(sessionID))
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
}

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
