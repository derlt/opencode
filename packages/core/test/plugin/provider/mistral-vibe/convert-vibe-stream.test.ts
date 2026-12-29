import { describe, expect, test } from "bun:test"
import type { LanguageModelV3FunctionTool, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { ConvertVibeStream } from "@opencode/core/plugin/provider/mistral-vibe/language-model/convert-vibe-stream"
import type { VibeSocket } from "@opencode/core/plugin/provider/mistral-vibe/vibe/socket"

const lookup: LanguageModelV3FunctionTool = {
  type: "function",
  name: "lookup",
  description: "Look up a value",
  inputSchema: { type: "object", properties: { key: { type: "string" } } },
}

type Recorded = { k: string; v: Record<string, unknown> }

const fixture = async (name: string) =>
  (await Bun.file(new URL(`./fixtures/${name}.jsonl`, import.meta.url)).text())
    .split("\n")
    .filter(Boolean)
    .map((line): Recorded => JSON.parse(line))

type Event =
  | { type: "notification"; method: string; params: Record<string, unknown> }
  | { type: "call"; params: Record<string, unknown> }

// Recorded notifications and socket requests, in the order they were seen
const events = (lines: Recorded[]) =>
  lines.flatMap((line): Event[] => {
    if (line.k === "rpc<-" && typeof line.v.method === "string")
      return [{ type: "notification", method: line.v.method, params: line.v.params as Record<string, unknown> }]
    if (line.k === "sock<-" && line.v.method === "tools/call")
      return [{ type: "call", params: line.v.params as Record<string, unknown> }]
    return []
  })

function fakeCall(params: Record<string, unknown>, answers: unknown[]): VibeSocket.Call {
  return {
    callbackId: String(params.callbackId),
    name: String(params.name),
    input: params.input,
    toolCallId: String(params.toolCallId),
    answer: (answer) => void answers.push(answer),
    closed: new Promise(() => {}),
  }
}

describe("ConvertVibeStream", () => {
  test("two parallel calls end the step with tool-calls, then the next step ends the Vibe turn", async () => {
    const all = events(await fixture("s3-barrier"))
    const answers: unknown[] = []
    let convert = ConvertVibeStream.make([lookup])
    const steps: LanguageModelV3StreamPart[][] = [[]]
    for (const event of all) {
      const out =
        event.type === "notification"
          ? convert.notification(event.method, event.params)
          : convert.call(fakeCall(event.params, answers))
      steps[steps.length - 1]!.push(...out.parts)
      if (out.finished === "tool-calls") {
        // opencode answers, calls llm.stream again, and the next step starts from the totals so far
        convert = ConvertVibeStream.make([lookup], convert.totals())
        steps.push([])
      }
    }
    const [first, second] = steps
    expect(answers).toEqual([])
    expect(first!.filter((part) => part.type === "tool-call").map((part) => part.toolName)).toEqual([
      "lookup",
      "lookup",
    ])
    const ids = first!.flatMap((part) => (part.type === "tool-call" ? [part.toolCallId] : []))
    expect(new Set(ids).size).toBe(2)
    expect(first!.filter((part) => part.type === "finish")).toHaveLength(1)
    const firstFinish = first!.find((part) => part.type === "finish")
    expect(firstFinish?.finishReason.unified).toBe("tool-calls")
    // 4,478 prompt (1,536 cached) and 59 completion tokens for the first model call
    expect(firstFinish?.usage.inputTokens).toEqual({
      total: 4478,
      noCache: 2942,
      cacheRead: 1536,
      cacheWrite: undefined,
    })
    expect(firstFinish?.usage.outputTokens.total).toBe(59)

    const text = second!
      .filter((part) => part.type === "text-delta")
      .map((part) => part.delta)
      .join("")
    expect(text).toContain("value-of-alpha")
    const secondFinish = second!.find((part) => part.type === "finish")
    expect(secondFinish?.finishReason.unified).toBe("stop")
    // every started part is closed
    const started = second!.flatMap((part) =>
      part.type === "text-start" || part.type === "reasoning-start" ? [part.id] : [],
    )
    const ended = second!.flatMap((part) =>
      part.type === "text-end" || part.type === "reasoning-end" ? [part.id] : [],
    )
    expect(ended.sort()).toEqual(started.sort())
  })

  test("a call for a tool opencode no longer offers is answered with an error and makes no part", () => {
    const answers: unknown[] = []
    const convert = ConvertVibeStream.make([lookup])
    const out = convert.call(fakeCall({ callbackId: "c", name: "opencode.gone", input: {}, toolCallId: "t1" }, answers))
    expect(out.parts).toEqual([])
    expect(answers).toHaveLength(1)
  })

  test("ignores notifications at or below the watermark", () => {
    const convert = ConvertVibeStream.make([lookup])
    const entry = { id: "assistant-1", type: "message", role: "assistant", content: [{ type: "text", text: "hi" }] }
    const first = convert.notification("history/entryAdded", { eventId: 5, entry })
    const repeat = convert.notification("history/entryAdded", { eventId: 5, entry })
    expect(first.parts.map((part) => part.type)).toEqual(["text-start", "text-delta"])
    expect(repeat.parts).toEqual([])
  })

  test("a Vibe built-in that succeeds fails the step", () => {
    const convert = ConvertVibeStream.make([lookup])
    convert.notification("history/entryAdded", {
      eventId: 1,
      entry: { id: "effect-1", type: "effect", title: "file_system.bash", state: { status: "running" } },
    })
    const out = convert.notification("history/entryUpdated", {
      eventId: 2,
      entryId: "effect-1",
      patch: [{ op: "replace", path: "/state/status", value: "completed" }],
    })
    expect(out.finished).toBe("bypassed")
    const error = out.parts.find((part) => part.type === "error")
    expect(error?.error).toBeInstanceOf(ConvertVibeStream.VibeError)
  })

  test("a denied Vibe built-in and Vibe's own tool discovery are ignored", () => {
    const convert = ConvertVibeStream.make([lookup])
    const denied = convert.notification("history/entryAdded", {
      eventId: 1,
      entry: { id: "effect-1", type: "effect", title: "file_system.bash", state: { status: "running" } },
    })
    const failed = convert.notification("history/entryUpdated", {
      eventId: 2,
      entryId: "effect-1",
      patch: [{ op: "replace", path: "/state/status", value: "failed" }],
    })
    expect(denied.parts).toEqual([])
    expect(failed.parts).toEqual([])
    expect(failed.finished).toBeUndefined()
  })

  test("a failed Vibe turn becomes an error with Vibe's code", () => {
    const convert = ConvertVibeStream.make([lookup])
    const out = convert.notification("turn/completed", {
      eventId: 1,
      turn: { status: "failed", retryable: false, error: { code: "invalid_api_key", message: "Invalid API key" } },
    })
    const error = out.parts.find((part) => part.type === "error")?.error
    expect(error).toBeInstanceOf(ConvertVibeStream.VibeError)
    expect(error instanceof ConvertVibeStream.VibeError && error.code).toBe("invalid_api_key")
  })

  // One converter per Vibe turn, as the session manager uses it
  const replayTurns = async (name: string) => {
    const turns: { parts: LanguageModelV3StreamPart[]; compacted: boolean; finished: string | undefined }[] = []
    let convert = ConvertVibeStream.make([lookup])
    let current = {
      parts: [] as LanguageModelV3StreamPart[],
      compacted: false,
      finished: undefined as string | undefined,
    }
    for (const event of events(await fixture(name))) {
      if (event.type !== "notification") continue
      const out = convert.notification(event.method, event.params)
      current.parts.push(...out.parts)
      current.compacted ||= out.compacted === true
      if (out.finished) {
        current.finished = out.finished
        turns.push(current)
        current = { parts: [], compacted: false, finished: undefined }
        convert = ConvertVibeStream.make([lookup], convert.totals(), convert.watermark())
      }
    }
    return turns
  }

  const textOf = (parts: LanguageModelV3StreamPart[]) => {
    const byPart = new Map<string, string>()
    for (const part of parts)
      if (part.type === "text-delta") byPart.set(part.id, (byPart.get(part.id) ?? "") + part.delta)
    return byPart
  }

  const balanced = (parts: LanguageModelV3StreamPart[]) => {
    const started = parts.flatMap((part) =>
      part.type === "text-start" || part.type === "reasoning-start" ? [part.id] : [],
    )
    const ended = parts.flatMap((part) => (part.type === "text-end" || part.type === "reasoning-end" ? [part.id] : []))
    return { started: started.sort(), ended: ended.sort() }
  }

  test("a model call retried mid-stream becomes closed parts and a new part, so the answer is not duplicated", async () => {
    const [turn] = await replayTurns("s17-failure")
    expect(turn!.finished).toBe("turn")
    const texts = [...textOf(turn!.parts).values()]
    // six abandoned attempts and the one that completed, each its own part
    expect(texts).toHaveLength(7)
    expect(texts.at(-1)).toBe("hello there from the fake model")
    expect(balanced(turn!.parts).started).toEqual(balanced(turn!.parts).ended)
    expect(turn!.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
  })

  test("a discarded answer closes its part and the turn still finishes", async () => {
    const [retry] = await replayTurns("s17-retry")
    expect(retry!.finished).toBe("turn")
    expect(balanced(retry!.parts).started).toEqual(balanced(retry!.parts).ended)
    const [interrupted] = await replayTurns("s17-interrupt")
    expect(balanced(interrupted!.parts).started).toEqual(balanced(interrupted!.parts).ended)
    expect(interrupted!.parts.at(-1)).toMatchObject({
      type: "finish",
      finishReason: { unified: "other", raw: "interrupted" },
    })
  })

  test("Vibe's automatic compaction is flagged, because its history no longer matches opencode's", async () => {
    const turns = await replayTurns("s17-compaction")
    expect(turns).toHaveLength(5)
    // The run compacts once, on the fourth turn
    expect(turns.map((turn) => turn.compacted)).toEqual([false, false, false, true, false])
    for (const turn of turns)
      expect(turn.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
  })

  test("Vibe retrying a model call after a server error needs nothing from opencode", async () => {
    const [turn] = await replayTurns("s17-retrying")
    expect(turn!.finished).toBe("turn")
    expect(textOf(turn!.parts).size).toBe(1)
  })
})

describe("refused calls", () => {
  const effect = (id: string, eventId: number) => ({
    eventId,
    entry: {
      id: `effect-${id}`,
      type: "effect",
      title: "opencode.lookup",
      toolCallId: id,
      state: { status: "running" },
    },
  })
  const call = (id: string, parent?: string) =>
    ({
      callbackId: `cb-${id}`,
      name: "opencode.lookup",
      input: {},
      toolCallId: id,
      parentSessionId: parent,
      answer: () => {},
      closed: new Promise<void>(() => {}),
    }) satisfies VibeSocket.Call

  test("a call Vibe fails itself, before the socket, does not leave the step waiting for it", () => {
    const convert = ConvertVibeStream.make([lookup])
    convert.notification("history/entryAdded", effect("a", 1))
    convert.notification("history/entryAdded", effect("b", 2))
    convert.notification("session/statsUpdated", { eventId: 3, stats: { modelCalls: 1 } })
    expect(convert.call(call("a")).finished).toBeUndefined()
    // Vibe refused b's input and settled its effect with no `tools/call`
    const out = convert.notification("history/entryUpdated", {
      eventId: 4,
      entryId: "effect-b",
      patch: [{ op: "replace", path: "/state/status", value: "failed" }],
    })
    expect(out.finished).toBe("tool-calls")
  })

  test("a call Vibe's subagent made is refused without leaving the step waiting for it", () => {
    const convert = ConvertVibeStream.make([lookup])
    convert.notification("history/entryAdded", effect("a", 1))
    convert.notification("history/entryAdded", effect("b", 2))
    convert.notification("session/statsUpdated", { eventId: 3, stats: { modelCalls: 1 } })
    expect(convert.call(call("b", "subagent")).finished).toBeUndefined()
    // the one real call completes the batch
    expect(convert.call(call("a")).finished).toBe("tool-calls")
  })

  test("a refused call that then settles as failed is dropped from the batch once, so the other calls still end it", () => {
    const convert = ConvertVibeStream.make([{ ...lookup, name: "read" }])
    const effect = (n: number, title: string) =>
      convert.notification("history/entryAdded", {
        entry: { id: `effect-${n}`, type: "effect", title, toolCallId: `call-${n}`, state: { status: "running" } },
      })
    const call = (n: number, name: string) =>
      convert.call({
        callbackId: `cb-${n}`,
        name,
        input: {},
        toolCallId: `call-${n}`,
        answer: () => {},
        closed: new Promise<void>(() => {}),
      })
    effect(1, "opencode.gone")
    effect(2, "opencode.read")
    effect(3, "opencode.read")
    convert.notification("session/statsUpdated", { stats: { modelCalls: 1 } })
    call(1, "opencode.gone")
    convert.notification("history/entryUpdated", {
      entryId: "effect-1",
      patch: [{ op: "replace", path: "/state/status", value: "failed" }],
    })
    expect(call(2, "opencode.read").finished).toBeUndefined()
    expect(call(3, "opencode.read").finished).toBe("tool-calls")
  })
})
