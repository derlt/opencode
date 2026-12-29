import { describe, expect } from "bun:test"
import { spawn } from "node:child_process"
import { Effect } from "effect"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { KV } from "@opencode/core/kv"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ID, make } from "@opencode/core/plugin/provider/mistral-vibe/index"
import { VibeProvider } from "@opencode/core/plugin/provider/mistral-vibe/provider"
import { eventually } from "../../../lib/eventually"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"

// Flags are off outside local and dev builds, and tests run on neither
process.env.OPENCODE_FLAGS = "mistral_vibe"

const it = testEffect(PluginTestLayer)
const integrationID = Integration.ID.make(VibeProvider.ID)
const fake = new URL("./lib/fake-vibe.ts", import.meta.url).pathname

const addPlugin = Effect.fn(function* (executable: () => string | undefined = () => process.execPath) {
  const host = yield* PluginHost.make(yield* Plugin.Service, ID)
  yield* make({
    executable,
    spawn: (path, args, options) =>
      spawn(path, [fake, ...args], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] }),
  }).effect(host)
})

const connect = Effect.gen(function* () {
  const credentials = yield* Credential.Service
  return yield* credentials.create({ integrationID, value: Credential.Key.make({ type: "key", key: "secret" }) })
})

const vibeModels = Effect.gen(function* () {
  const models = yield* Model.Service
  return (yield* models.all()).filter((model) => model.providerID === VibeProvider.ID)
})

describe("MistralVibePlugin", () => {
  it.live("starts without models, and connecting fills and saves the list from Vibe", () =>
    Effect.gen(function* () {
      yield* addPlugin()
      expect(yield* vibeModels).toEqual([])

      yield* connect
      const models = yield* eventually(vibeModels, (models) => models.length > 0)
      const large = models.find((model) => model.id === "mistral-large-4-0")
      expect(large?.name).toBe("Mistral Large 4")
      expect(large?.limit).toEqual({ context: 1_048_576, output: 0 })
      expect(large?.capabilities.input).toEqual(["text", "image"])
      expect(large?.variants).toContainEqual({ id: Model.VariantID.make("high"), settings: { effort: "high" } })
      expect(models.find((model) => model.id === "glm-5.3")?.capabilities.input).toEqual(["text"])

      const store = PluginHost.storage(yield* KV.Service, ID)
      expect(yield* store.get("models")).toHaveProperty("models.length", 2)
    }),
  )

  it.live("lists the full model list when a key is connected, not just Vibe's built-ins", () =>
    Effect.gen(function* () {
      yield* addPlugin()
      yield* connect
      const models = yield* eventually(vibeModels, (models) => models.length > 0)
      expect(models).toHaveLength(2)
      expect(models.some((model) => model.id === "glm-5.3")).toBe(true)
      expect(models.some((model) => model.id === "mistral-large-4-0")).toBe(true)
    }),
  )

  it.live("repairs a list saved without a key when the plugin starts with a connection", () =>
    Effect.gen(function* () {
      const store = PluginHost.storage(yield* KV.Service, ID)
      yield* store.set("models", {
        models: [{ id: "mistral-large-4-0", name: "Mistral Large 4", efforts: [], images: true }],
      })
      yield* connect
      yield* addPlugin()
      const models = yield* eventually(vibeModels, (models) => models.some((model) => model.id === "glm-5.3"))
      expect(models.find((model) => model.id === "glm-5.3")?.status).toBe("active")
    }),
  )

  it.live("Locations that start share one check of Vibe", () =>
    Effect.gen(function* () {
      const store = PluginHost.storage(yield* KV.Service, ID)
      yield* connect
      const checks = { count: 0 }
      const plugin = make({
        executable: () => process.execPath,
        spawn: (path, args, options) => {
          checks.count += 1
          return spawn(path, [fake, ...args], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] })
        },
      })
      const host = yield* PluginHost.make(yield* Plugin.Service, ID)
      yield* plugin.effect(host)
      yield* plugin.effect(host)
      yield* eventually(store.get("models"), (models) => models !== undefined)
      yield* plugin.effect(host)
      yield* Effect.sleep("300 millis")
      expect(checks.count).toBe(1)
    }),
  )

  it.live("keeps a saved model usable but deprecated when Vibe no longer lists it", () =>
    Effect.gen(function* () {
      const store = PluginHost.storage(yield* KV.Service, ID)
      yield* store.set("models", {
        models: [{ id: "mistral-medium-latest", name: "Mistral Medium", efforts: [], images: true }],
      })
      yield* addPlugin()
      yield* connect
      const models = yield* eventually(vibeModels, (models) => models.some((model) => model.id === "mistral-large-4-0"))
      expect(models.find((model) => model.id === "mistral-medium-latest")?.status).toBe("deprecated")
      expect(models.find((model) => model.id === "mistral-large-4-0")?.status).toBe("active")
    }),
  )

  it.live("signs in to a Mistral account with a device code and lists models with it", () =>
    Effect.gen(function* () {
      yield* addPlugin()
      const integrations = yield* Integration.Service
      const attempt = yield* integrations.oauth.connect({
        integrationID,
        methodID: Integration.MethodID.make("account"),
      })
      expect(attempt.instructions).toContain("enter code: ABCD")

      const models = yield* eventually(vibeModels, (models) => models.length > 0)
      expect(models).toHaveLength(2)
      const credentials = yield* (yield* Credential.Service).list(integrationID)
      expect(credentials[0]?.value).toMatchObject({ type: "oauth", methodID: "account", access: "vibe-account" })
    }),
  )

  it.live("reports a missing Vibe on the connection", () =>
    Effect.gen(function* () {
      yield* addPlugin(() => undefined)
      yield* connect
      const status = yield* eventually(
        Effect.gen(function* () {
          const integration = yield* (yield* Integration.Service).get(integrationID)
          return integration?.connections[0]?.status
        }),
        (status) => status !== undefined,
      )
      expect(status).toMatchObject({ status: "needs_auth" })
      expect(JSON.stringify(status)).toContain("uv tool install mistral-vibe")
      expect(yield* vibeModels).toEqual([])
    }),
  )
})
