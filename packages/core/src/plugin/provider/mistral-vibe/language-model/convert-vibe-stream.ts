export * as ConvertVibeStream from "./convert-vibe-stream.js"

import type { LanguageModelV3FunctionTool, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider"
import type { VibeSocket } from "../vibe/socket.js"
import { VibeToolNames } from "../tools/names.js"

/** Running session totals from `session/statsUpdated`. A step's usage is the difference between two of them. */
export interface Totals {
  readonly modelCalls: number
  readonly prompt: number
  readonly completion: number
  readonly cached: number
  readonly context: number
}

export const EMPTY_TOTALS: Totals = { modelCalls: 0, prompt: 0, completion: 0, cached: 0, context: 0 }

export class VibeError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly retryable: boolean,
  ) {
    super(message)
  }
}

export type Finished = "tool-calls" | "turn" | "bypassed"

export interface Output {
  readonly parts: LanguageModelV3StreamPart[]
  /**
   * The step is over: `tool-calls` when calls are held, `turn` when the Vibe turn ended. After `bypassed` the Vibe turn
   * still runs, so its process must stop.
   */
  readonly finished?: Finished
  /**
   * Vibe compacted its own history, so it no longer matches opencode's. Automatic compaction arrives as a `checkpoint`
   * entry with `kind: "compaction"`, not as a `session/compacted` notification. Both count.
   */
  readonly compacted?: true
}

/** What opencode's tools look like to Vibe's deny layer: a success of one of these means the deny layer did not hold. */
const SETTLED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"])

const isBuiltinFileOrShell = (title: string) => title.startsWith("file_system.") || title === "bash"

export function make(
  tools: readonly LanguageModelV3FunctionTool[],
  baseline: Totals = EMPTY_TOTALS,
  startWatermark = 0,
) {
  // Vibe retries a model call by resetting the entry's text, so one entry can span several parts: `n` numbers them
  const open = new Map<string, { kind: "text" | "reasoning"; n: number }>()
  const effects = new Map<string, { title: string; toolCallId: string }>()
  const arrivedIds = new Set<string>()
  let totals = baseline
  let watermark = startWatermark
  // opencode effects of the model response in flight, and how many of their `tools/call` requests arrived
  let expected = 0
  let arrived = 0
  let closedBatch = false
  let done = false

  const finishTools = (): Output => {
    done = true
    return { parts: [...closeOpen(), finish("tool-calls")], finished: "tool-calls" }
  }

  function finish(reason: "tool-calls" | "stop" | "other", raw?: string): LanguageModelV3StreamPart {
    return {
      type: "finish",
      finishReason: { unified: reason, raw: raw ?? (reason === "tool-calls" ? "tool_calls" : undefined) },
      usage: usage(baseline, totals),
    }
  }

  const partID = (id: string, entry: { n: number }) => (entry.n === 0 ? id : `${id}~${entry.n}`)

  function closeOpen(): LanguageModelV3StreamPart[] {
    const parts = [...open.entries()].map(
      ([id, entry]): LanguageModelV3StreamPart => ({ type: `${entry.kind}-end`, id: partID(id, entry) }),
    )
    open.clear()
    return parts
  }

  // One expected call will never arrive. With none left, a later response starts a new batch.
  const drop = (): Output | undefined => {
    expected = Math.max(0, expected - 1)
    if (expected === 0) closedBatch = false
    return checkBatch()
  }

  const checkBatch = (): Output | undefined => {
    if (closedBatch && expected > 0 && arrived === expected) return finishTools()
    return undefined
  }

  return {
    totals: () => totals,
    watermark: () => watermark,

    notification(method: string, params: Record<string, unknown>): Output {
      if (done) return { parts: [] }
      const eventId = typeof params.eventId === "number" ? params.eventId : undefined
      // Notifications at or below the watermark were already seen
      if (eventId !== undefined) {
        if (eventId <= watermark) return { parts: [] }
        watermark = eventId
      }

      if (method === "session/compacted") return { parts: [], compacted: true }
      if (method === "history/entryAdded") return added(record(params.entry))
      if (method === "history/entryUpdated") return updated(String(params.entryId), params.patch)
      if (method === "session/statsUpdated") return stats(record(params.stats))
      if (method === "turn/completed") return completed(record(params.turn))
      return { parts: [] }
    },

    /** An opencode tool call arrived on the socket. `undefined` parts mean it was refused and answered with an error. */
    call(call: VibeSocket.Call): Output {
      if (done) {
        // Unanswered, Vibe would hold the connection open for `toolTimeoutSeconds`
        call.answer({ error: { message: "The step already ended" } })
        return { parts: [] }
      }
      const toolName = VibeToolNames.original(call.name, tools)
      if (!toolName || call.parentSessionId) {
        call.answer({ error: { message: `${call.name} is not available here` } })
        // Its effect was counted when it was added, but it will never become a tool call, so the batch must not wait for
        // it. The effect settles as failed later, which must not drop it a second time.
        arrivedIds.add(call.toolCallId)
        return drop() ?? { parts: [] }
      }
      arrived += 1
      arrivedIds.add(call.toolCallId)
      const parts: LanguageModelV3StreamPart[] = [
        { type: "tool-call", toolCallId: call.toolCallId, toolName, input: JSON.stringify(call.input ?? {}) },
      ]
      const end = checkBatch()
      return end ? { parts: [...parts, ...end.parts], finished: end.finished } : { parts }
    },
  }

  function added(entry: Record<string, unknown>): Output {
    const id = String(entry.id)
    const parts: LanguageModelV3StreamPart[] = []
    // Automatic compaction. Its entry settles later, but the history has already diverged.
    if (entry.type === "checkpoint" && entry.kind === "compaction") return { parts: [], compacted: true }
    if (entry.type === "message" && entry.role === "assistant") {
      open.set(id, { kind: "text", n: 0 })
      parts.push({ type: "text-start", id })
      const text = firstText(entry.content)
      if (text) parts.push({ type: "text-delta", id, delta: text })
      if (entry.generationStatus === "completed") parts.push(...end(id))
    }
    if (entry.type === "reasoning") {
      open.set(id, { kind: "reasoning", n: 0 })
      parts.push({ type: "reasoning-start", id })
      if (typeof entry.text === "string" && entry.text) parts.push({ type: "reasoning-delta", id, delta: entry.text })
      if (entry.generationStatus === "completed") parts.push(...end(id))
    }
    if (entry.type === "effect") {
      const title = String(entry.title)
      effects.set(id, { title, toolCallId: String(entry.toolCallId) })
      if (VibeToolNames.isOpencodeTitle(title)) expected += 1
      else if (isBuiltinFileOrShell(title) && record(entry.state).status === "completed") return bypassed(title)
    }
    return { parts }
  }

  function updated(entryId: string, patch: unknown): Output {
    const parts: LanguageModelV3StreamPart[] = []
    const ops = Array.isArray(patch) ? patch.map(record) : []
    for (const op of ops) {
      const entry = open.get(entryId)
      const isText = op.path === "/content/0/text"
      const isReasoning = op.path === "/text"
      if ((isText || isReasoning) && entry && typeof op.value === "string") {
        if (op.op === "append") parts.push({ type: `${entry.kind}-delta`, id: partID(entryId, entry), delta: op.value })
        // A retried model call resets the text. opencode cannot take back what it streamed, so the abandoned attempt
        // stays as a closed part and the new attempt gets a part of its own.
        if (op.op === "replace") {
          parts.push({ type: `${entry.kind}-end`, id: partID(entryId, entry) })
          entry.n += 1
          parts.push({ type: `${entry.kind}-start`, id: partID(entryId, entry) })
          if (op.value) parts.push({ type: `${entry.kind}-delta`, id: partID(entryId, entry), delta: op.value })
        }
      }
      if (op.path === "/generationStatus" && op.value === "completed") parts.push(...end(entryId))
      // A discarded answer (retry, interrupt, steer, failure) is over. A failed turn reports its error itself.
      if (op.path === "/outcome" && record(op.value).type === "discarded") parts.push(...end(entryId))
      const effect = op.path === "/state/status" ? effects.get(entryId) : undefined
      if (effect && op.value === "completed" && isBuiltinFileOrShell(effect.title)) return bypassed(effect.title)
      // Vibe can fail a call itself, before it reaches the socket (input that is not an object, a call naming no Turn),
      // so the batch must not wait for a `tools/call` that will never come
      if (
        effect &&
        VibeToolNames.isOpencodeTitle(effect.title) &&
        SETTLED.has(String(op.value)) &&
        !arrivedIds.has(effect.toolCallId)
      ) {
        arrivedIds.add(effect.toolCallId)
        const out = drop()
        if (out) return { ...out, parts: [...parts, ...out.parts] }
      }
    }
    return { parts }
  }

  function end(id: string): LanguageModelV3StreamPart[] {
    const entry = open.get(id)
    if (!entry) return []
    open.delete(id)
    return [{ type: `${entry.kind}-end`, id: partID(id, entry) }]
  }

  function stats(next: Record<string, unknown>): Output {
    totals = {
      modelCalls: number(next.modelCalls, totals.modelCalls),
      prompt: number(next.sessionPromptTokens, totals.prompt),
      completion: number(next.sessionCompletionTokens, totals.completion),
      cached: number(next.sessionCachedTokens, totals.cached),
      context: number(next.contextTokens, totals.context),
    }
    // The stats event that closes a model call comes after the response's effect entries and before any `tools/call`
    if (expected > 0) closedBatch = true
    return checkBatch() ?? { parts: [] }
  }

  function completed(turn: Record<string, unknown>): Output {
    done = true
    const status = turn.status
    const parts = closeOpen()
    if (status === "failed") {
      const error = record(turn.error)
      return {
        parts: [
          ...parts,
          {
            type: "error",
            error: new VibeError(
              typeof error.message === "string" ? error.message : "Vibe could not finish its reply",
              typeof error.code === "string" ? error.code : undefined,
              turn.retryable === true,
            ),
          },
        ],
        finished: "turn",
      }
    }
    return {
      parts: [
        ...parts,
        finish(status === "completed" ? "stop" : "other", typeof status === "string" ? status : undefined),
      ],
      finished: "turn",
    }
  }

  // A Vibe built-in that succeeded would have bypassed opencode's permission system.
  function bypassed(title: string): Output {
    done = true
    return {
      parts: [
        ...closeOpen(),
        {
          type: "error",
          error: new VibeError(
            `Vibe ran its own ${title} tool, which opencode does not allow`,
            "builtin_succeeded",
            false,
          ),
        },
      ],
      finished: "bypassed",
    }
  }
}

/** Per-step usage: the totals now, less the totals when the step began. */
export function usage(before: Totals, after: Totals): LanguageModelV3Usage {
  const prompt = Math.max(0, after.prompt - before.prompt)
  const cached = Math.min(prompt, Math.max(0, after.cached - before.cached))
  const completion = Math.max(0, after.completion - before.completion)
  return {
    inputTokens: { total: prompt, noCache: prompt - cached, cacheRead: cached, cacheWrite: undefined },
    outputTokens: { total: completion, reasoning: undefined, text: completion },
  }
}

function firstText(content: unknown) {
  if (!Array.isArray(content)) return ""
  const first = record(content[0])
  return typeof first.text === "string" ? first.text : ""
}

function number(value: unknown, fallback: number) {
  return typeof value === "number" ? value : fallback
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
