export * as VibeProvider from "./provider.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema, Stream, SubscriptionRef } from "effect"
import { Model } from "../../../model.js"
import { Provider } from "../../../provider.js"
import { activeCredential } from "../credential-settings.js"
import type { VibeProbe } from "./vibe/probe.js"
import type { VibeStatus } from "./vibe/status.js"

export const ID = Provider.ID.mistralVibe
export const PACKAGE = "@opencode/mistral-vibe"

/**
 * Vibe clamps a compaction threshold to 24,000 tokens under the model's window, so this only means "as late as Vibe
 * allows". opencode compacts long before, and Vibe's own compaction would make its history drift from opencode's.
 */
export const COMPACT_THRESHOLD = 5_000_000

/**
 * How long Vibe waits for the first output of a model call before it retries. opencode's own default (300 s) is for a
 * plain request, but here a stalled call is retried by Vibe (once), and stalls seen (15 to 75 s, with no link to the
 * prompt size) cost less when the first wait ends early. It must stay above the slowest healthy first token: a
 * reasoning model at high effort on a large context took over 60 s, failed both tries and ended the step. A
 * `headerTimeout` in the provider's settings replaces it.
 */
export const HEADER_TIMEOUT_MS = 180_000

// The model list kept between starts, so opencode lists models without running Vibe
const CatalogModel = Schema.Struct({
  id: Schema.String,
  /** The name Vibe lists the model under, which can differ from its alias (`id`). */
  vibeName: Schema.optionalKey(Schema.String),
  name: Schema.String,
  efforts: Schema.Array(Schema.String),
  images: Schema.Boolean,
  contextWindow: Schema.optionalKey(Schema.Number),
  hidden: Schema.optionalKey(Schema.Boolean),
})
type CatalogModel = typeof CatalogModel.Type
const Catalog = Schema.Struct({ models: Schema.Array(CatalogModel) })
type Catalog = typeof Catalog.Type
const CATALOG_KEY = "models"

export const catalog = Effect.fn("VibeProvider.catalog")(function* (ctx: Context) {
  const saved = Schema.decodeUnknownOption(Catalog)(yield* ctx.storage.get(CATALOG_KEY))
  return Option.getOrElse(saved, (): Catalog => ({ models: [] }))
})

export const register = Effect.fn("VibeProvider.register")(function* (ctx: Context, status: VibeStatus.Interface) {
  const current = { catalog: yield* catalog(ctx) }

  yield* ctx.provider.transform((editor) => {
    // Prices are not in Vibe's model list, so use models.dev's Mistral prices by model ID
    const prices = editor.get(Provider.ID.mistral)?.models
    editor.add({
      info: { id: ID, name: "Mistral Vibe", activation: "auto", package: Provider.aisdk(PACKAGE) },
      models: current.catalog.models.map((model) => toModel(model, prices)),
    })
  })

  yield* SubscriptionRef.changes(status.state).pipe(
    Stream.runForEach((state) =>
      Effect.gen(function* () {
        if (state.type !== "ready") return
        const stored = yield* catalog(ctx)
        const next: Catalog = { models: merge(state.probe.models, stored.models) }
        if (JSON.stringify(next) === JSON.stringify(current.catalog)) return
        current.catalog = next
        yield* ctx.storage.set(CATALOG_KEY, next)
        yield* ctx.provider.reload()
      }),
    ),
    Effect.forkScoped,
  )

  // Check on every start while connected, in the background. The saved list is only as good as the key it was probed
  // with, and a list saved without one holds just Vibe's two built-in models. Every Location does this, so they share
  // one check.
  if (yield* ctx.integration.connection.active(ID)) {
    yield* status.refresh(true).pipe(Effect.forkScoped)
  }
})

/**
 * The API key from the connected credential, else from the provider's settings. Vibe lists only its two built-in models
 * until it has an account's key, so the probe and every session need this.
 */
export const apiKey = Effect.fn("VibeProvider.apiKey")(function* (ctx: Context) {
  const { credential } = yield* activeCredential(ctx, ID)
  if (credential?.type === "key") return credential.key
  if (credential?.type === "oauth") return credential.access
  const provider = yield* ctx.provider.get({ providerID: ID }).pipe(Effect.option)
  if (Option.isNone(provider)) return undefined
  const key = provider.value.data.settings?.apiKey
  return typeof key === "string" ? key : undefined
})

// Names change between `config/read` and a running session (`mistral-medium-latest` then `mistral-medium-3.5`), so every
// ID ever listed is kept, and a model that is no longer listed is hidden, not dropped.
function merge(listed: readonly VibeProbe.Model[], saved: readonly CatalogModel[]) {
  const result = new Map<string, CatalogModel>()
  for (const model of listed) {
    result.set(model.alias, {
      id: model.alias,
      vibeName: model.name,
      name: model.displayName,
      efforts: model.efforts,
      images: model.supportsImages,
      contextWindow: model.contextWindow,
    })
  }
  for (const model of saved) {
    if (!result.has(model.id)) result.set(model.id, { ...model, hidden: true })
  }
  return [...result.values()]
}

function toModel(model: CatalogModel, prices: ReadonlyMap<string, Model.Info> | undefined): Model.Info {
  const defaults = Model.Info.default(ID, Model.ID.make(model.id))
  const priced = prices?.get(model.id)
  return {
    ...defaults,
    name: model.name,
    limit: { context: model.contextWindow ?? defaults.limit.context, output: 0 },
    family: undefined,
    capabilities: { tools: true, input: model.images ? ["text", "image"] : ["text"], output: ["text"] },
    variants: model.efforts.map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
    cost: priced?.cost ?? [],
    status: model.hidden ? "deprecated" : defaults.status,
  }
}
