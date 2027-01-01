import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { VibeSessions } from "@opencode/core/plugin/provider/mistral-vibe/vibe/session"

const fake = new URL("./lib/fake-vibe.ts", import.meta.url).pathname

const lookup: LanguageModelV3FunctionTool = {
  type: "function",
  name: "lookup",
  description: "Look up a value",
  inputSchema: { type: "object", properties: { key: { type: "string" } } },
}

function memoryStore() {
  const saved = new Map<string, VibeSessions.Saved>()
  return {
    saved,
    store: {
      get: async (id: string) => saved.get(id),
      set: async (id: string, value: VibeSessions.Saved) => void saved.set(id, value),
      remove: async (id: string) => void saved.delete(id),
    } satisfies VibeSessions.Store,
  }
}

const sessions = (store: VibeSessions.Store, idleMs?: number, mode = "ok", version = "3.2.0", log?: string) =>
  VibeSessions.make({
    executable: () => process.execPath,
    env: async () =>
      ({
        ...process.env,
        FAKE_VIBE_MODE: mode,
        FAKE_VIBE_VERSION: version,
        ...(log ? { FAKE_VIBE_LOG: log } : {}),
      }) as Record<string, string>,
    cwd: process.cwd(),
    store,
    clientVersion: "test",
    idleMs,
    spawn: (executable, args, options) =>
      spawn(executable, [fake, ...args], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] }),
  })

const system: LanguageModelV3Message = { role: "system", content: "You are helpful." }
const user = (text: string): LanguageModelV3Message => ({ role: "user", content: [{ type: "text", text }] })

const asked: LanguageModelV3Prompt = [system, user("Look up alpha")]
const answered: LanguageModelV3Prompt = [
  ...asked,
  {
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { key: "alpha" } }],
  },
  {
    role: "tool",
    content: [
      { type: "tool-result", toolCallId: "call-1", toolName: "lookup", output: { type: "text", value: "value-42" } },
    ],
  },
]

function request(sessionID: string, prompt: LanguageModelV3Prompt) {
  const parts: LanguageModelV3StreamPart[] = []
  return {
    parts,
    value: {
      sessionID,
      model: "m",
      prompt,
      tools: [lookup],
      emit: (part: LanguageModelV3StreamPart) => void parts.push(part),
    },
  }
}

describe("VibeSessions", () => {
  test("a tool call holds the step open, then its result lets the Vibe turn finish", async () => {
    const { store, saved } = memoryStore()
    const manager = sessions(store)
    try {
      const first = request("ses_1", asked)
      await manager.run(first.value, new AbortController().signal)
      expect(first.parts.filter((part) => part.type === "tool-call").map((part) => part.toolName)).toEqual(["lookup"])
      expect(first.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })

      const second = request("ses_1", answered)
      await manager.run(second.value, new AbortController().signal)
      const text = second.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
      expect(text).toBe("got value-42 via m")
      expect(second.parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      // 220 prompt tokens in all, 100 of them before this step began
      expect(second.parts.at(-1)).toMatchObject({ usage: { inputTokens: { total: 120 }, outputTokens: { total: 15 } } })
      expect(saved.get("ses_1")).toMatchObject({ vibeSessionId: "sess-1", userSeen: 1 })
    } finally {
      await manager.close()
    }
  })

  test("a tool error reaches Vibe as an error field the model reads, not as a malformed reply", async () => {
    const { store } = memoryStore()
    const manager = sessions(store)
    try {
      await manager.run(request("ses_5", asked).value, new AbortController().signal)
      const denied: LanguageModelV3Prompt = [
        ...asked,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { key: "alpha" } }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "lookup",
              output: { type: "error-text", value: "permission denied by the user" },
            },
          ],
        },
      ]
      const out = request("ses_5", denied)
      await manager.run(out.value, new AbortController().signal)
      const text = out.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
      expect(text).toBe("got error: permission denied by the user via m")
    } finally {
      await manager.close()
    }
  })

  test("a long tool result is cut below Vibe's limit, with guidance that works without Vibe's file tools", async () => {
    const { store } = memoryStore()
    const manager = sessions(store)
    try {
      await manager.run(request("ses_9", asked).value, new AbortController().signal)
      const long = "a".repeat(5_000) + "MIDDLE" + "b".repeat(60_000) + "END"
      const out = request("ses_9", [
        ...asked,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { key: "alpha" } }],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "call-1", toolName: "lookup", output: { type: "text", value: long } },
          ],
        },
      ])
      await manager.run(out.value, new AbortController().signal)
      const text = out.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
      expect(text.length).toBeLessThan(VibeSessions.MAX_RESULT_JSON_CHARS)
      expect(text).toContain("narrower request")
      expect(text).toContain("END")
      expect(text).toContain("a".repeat(5_000))
      // a short result is left alone
      expect(VibeSessions.fit("short")).toBe("short")
    } finally {
      await manager.close()
    }
  })

  test("an image the user attaches is sent to Vibe inline, not dropped", async () => {
    const { store } = memoryStore()
    const manager = sessions(store)
    try {
      const png = new Uint8Array([137, 80, 78, 71])
      const prompt: LanguageModelV3Prompt = [
        system,
        {
          role: "user",
          content: [
            { type: "text", text: "What is in this image?" },
            { type: "file", mediaType: "image/png", data: png, filename: "shot.png" },
            { type: "file", mediaType: "application/pdf", data: png },
          ],
        },
      ]
      await manager.run(request("ses_10", prompt).value, new AbortController().signal)
      const answered: LanguageModelV3Prompt = [
        ...prompt,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { key: "alpha" } }],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "call-1", toolName: "lookup", output: { type: "text", value: "v" } },
          ],
        },
      ]
      const out = request("ses_10", answered)
      await manager.run(out.value, new AbortController().signal)
      const text = out.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
      const blocks: {
        type: string
        text?: string
        attachment?: { source: { kind: string; data: string }; alias: string; mimeType: string }
      }[] = JSON.parse(text.slice(text.indexOf("with an image: ") + "with an image: ".length))
      expect(blocks.map((block) => block.type)).toEqual(["text", "image", "text"])
      expect(blocks[1]!.attachment).toEqual({
        source: { kind: "inline", data: Buffer.from(png).toString("base64") },
        alias: "shot.png",
        mimeType: "image/png",
      })
      // a file that is not an image is said, not sent
      expect(blocks[2]!.text).toContain("application/pdf file omitted")
    } finally {
      await manager.close()
    }
  })

  test("an image in a tool result is replaced by a note, never sent as base64 text", async () => {
    const { store } = memoryStore()
    const manager = sessions(store)
    try {
      await manager.run(request("ses_8", asked).value, new AbortController().signal)
      const withImage: LanguageModelV3Prompt = [
        ...asked,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { key: "alpha" } }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call-1",
              toolName: "lookup",
              output: {
                type: "content",
                value: [
                  { type: "text", text: "screenshot taken" },
                  { type: "file-data", data: "AAAA".repeat(1000), mediaType: "image/png" },
                ],
              },
            },
          ],
        },
      ]
      const out = request("ses_8", withImage)
      await manager.run(out.value, new AbortController().signal)
      const text = out.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
      expect(text).toContain("screenshot taken")
      expect(text).toContain("[file-data omitted")
      expect(text).not.toContain("AAAA")
    } finally {
      await manager.close()
    }
  })

  test("changing the model or effort switches the running Vibe session instead of restarting it", async () => {
    const { store } = memoryStore()
    const manager = sessions(store)
    try {
      await manager.run(request("ses_6", asked).value, new AbortController().signal)
      await manager.run(request("ses_6", answered).value, new AbortController().signal)
      const next: LanguageModelV3Prompt = [
        ...answered,
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        user("again"),
      ]
      const switched = request("ses_6", next)
      await manager.run({ ...switched.value, model: "other-model" }, new AbortController().signal)
      const call = switched.parts.find((part) => part.type === "tool-call")
      expect(call).toBeDefined()
      const finish = request("ses_6", [
        ...next,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { key: "alpha" } }],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "call-1", toolName: "lookup", output: { type: "text", value: "v" } },
          ],
        },
      ])
      await manager.run({ ...finish.value, model: "other-model" }, new AbortController().signal)
      const text = finish.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
      expect(text).toBe("got v via other-model")
    } finally {
      await manager.close()
    }
  })

  test("after Vibe compacts on its own, the next message starts a new Vibe session with opencode's history", async () => {
    const { store, saved } = memoryStore()
    const manager = sessions(store, undefined, "compact")
    try {
      await manager.run(request("ses_7", asked).value, new AbortController().signal)
      await manager.run(request("ses_7", answered).value, new AbortController().signal)
      // Vibe's history no longer matches, so the next message cannot just continue it
      expect(saved.get("ses_7")?.compacted).toBe(true)
      const next: LanguageModelV3Prompt = [
        ...answered,
        { role: "assistant", content: [{ type: "text", text: "got value-42 via m" }] },
        user("again"),
      ]
      const out = request("ses_7", next)
      await manager.run(out.value, new AbortController().signal)
      expect(out.parts.some((part) => part.type === "tool-call")).toBe(true)
      expect(saved.get("ses_7")).toMatchObject({
        vibeSessionId: "sess-1",
        replaced: ["sess-1"],
        userSeen: 2,
        compacted: false,
      })
    } finally {
      await manager.close()
    }
  })

  test("a new process after a stop resumes the saved Vibe session instead of starting another", async () => {
    const { store, saved } = memoryStore()
    const first = sessions(store)
    const opening = request("ses_2", asked)
    await first.run(opening.value, new AbortController().signal)
    await first.run(request("ses_2", answered).value, new AbortController().signal)
    await first.close()
    expect(saved.get("ses_2")?.userSeen).toBe(1)

    // opencode restarts: nothing live, the store remembers
    const restarted = sessions(store)
    try {
      const next: LanguageModelV3Prompt = [
        ...answered,
        { role: "assistant", content: [{ type: "text", text: "got value-42" }] },
        user("again"),
      ]
      const out = request("ses_2", next)
      await restarted.run(out.value, new AbortController().signal)
      expect(out.parts.some((part) => part.type === "tool-call")).toBe(true)
      expect(saved.get("ses_2")?.vibeSessionId).toBe("sess-1")
      expect(saved.get("ses_2")?.replaced).toEqual([])
    } finally {
      await restarted.close()
    }
  })

  test("a session on 3.2.2 turns Vibe's todo plan off, every start names no project, and older Vibe is never sent a field it refuses", async () => {
    type Opening = { method: string; agentConfig: { todoPlan?: boolean }; project?: { kind?: string } }
    const log = join(await mkdtemp(join(tmpdir(), "fake-vibe-")), "sessions.log")

    // 3.2.0 and 3.2.1 forbid an `agentConfig` field they do not know, so these steps only finish without it
    for (const version of ["3.2.0", "3.2.1"]) {
      const { store } = memoryStore()
      const older = sessions(store, undefined, "ok", version, log)
      try {
        const first = request("ses_plan", asked)
        await older.run(first.value, new AbortController().signal)
        expect(first.parts.some((part) => part.type === "error")).toBe(false)
      } finally {
        await older.close()
      }
    }

    // 3.2.2 starts the session with the plan off, and resumes it with the same setting after opencode restarts
    const { store } = memoryStore()
    const current = sessions(store, undefined, "ok", "3.2.2", log)
    await current.run(request("ses_plan", asked).value, new AbortController().signal)
    await current.close()
    const restarted = sessions(store, undefined, "ok", "3.2.2", log)
    try {
      const resumed = request("ses_plan", [
        ...answered,
        { role: "assistant", content: [{ type: "text", text: "got value-42" }] },
        user("again"),
      ])
      await restarted.run(resumed.value, new AbortController().signal)
      expect(resumed.parts.some((part) => part.type === "error")).toBe(false)
    } finally {
      await restarted.close()
    }

    const openings = (await Bun.file(log).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Opening)
    const starts = openings.filter((entry) => entry.method === "session/start")
    expect(starts.map((entry) => entry.agentConfig.todoPlan)).toEqual([undefined, undefined, false])
    // 3.2.10 stamps the local project of the cwd when a start names none, so every start names `none`. Every release
    // this provider supports takes the field, so it is sent whatever the version.
    expect(starts.map((entry) => entry.project)).toEqual(starts.map(() => ({ kind: "none" })))
    const resumes = openings.filter((entry) => entry.method === "session/resume")
    expect(resumes.map((entry) => entry.agentConfig.todoPlan)).toEqual([false])
  })

  test("deleting a session after an opencode restart still deletes its Vibe sessions, through a short-lived process", async () => {
    const log = join(await mkdtemp(join(tmpdir(), "fake-vibe-")), "deleted.log")
    process.env.FAKE_VIBE_DELETE_LOG = log
    try {
      const { store, saved } = memoryStore()
      const first = sessions(store)
      await first.run(request("ses_9", asked).value, new AbortController().signal)
      await first.run(request("ses_9", answered).value, new AbortController().signal)
      await first.close()
      expect(saved.get("ses_9")?.vibeSessionId).toBe("sess-1")

      // opencode restarts: no live process, only the store remembers
      const restarted = sessions(store)
      await restarted.remove("ses_9")
      await restarted.close()
      expect(await Bun.file(log).text()).toBe(JSON.stringify(["sess-1"]) + "\n")
      expect(saved.has("ses_9")).toBe(false)
    } finally {
      delete process.env.FAKE_VIBE_DELETE_LOG
    }
  })

  test("a follow-up that Vibe has not seen is injected as a list of blocks, which the real server requires", async () => {
    const { store, saved } = memoryStore()
    const manager = sessions(store)
    try {
      await manager.run(request("ses_10", asked).value, new AbortController().signal)
      await manager.run(request("ses_10", answered).value, new AbortController().signal)
      // A history Vibe has not seen: more user messages than it counted
      const next: LanguageModelV3Prompt = [
        ...answered,
        { role: "assistant", content: [{ type: "text", text: "got value-42" }] },
        user("second"),
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        user("third"),
      ]
      const out = request("ses_10", next)
      await manager.run(out.value, new AbortController().signal)
      expect(out.parts.some((part) => part.type === "error")).toBe(false)
      expect(saved.get("ses_10")).toMatchObject({ replaced: ["sess-1"], userSeen: 3 })
    } finally {
      await manager.close()
    }
  })

  test("held calls nobody answers are released when opencode stops the session", async () => {
    const { store } = memoryStore()
    const manager = sessions(store)
    try {
      const first = request("ses_3", asked)
      await manager.run(first.value, new AbortController().signal)
      // opencode goes idle without calling llm.stream again: the held connection is answered with an error
      await manager.idle("ses_3")
      const again = request("ses_3", [
        ...asked,
        { role: "assistant", content: [{ type: "text", text: "stopped" }] },
        user("Look up alpha"),
      ])
      await manager.run(again.value, new AbortController().signal)
      expect(again.parts.some((part) => part.type === "tool-call")).toBe(true)
    } finally {
      await manager.close()
    }
  })

  test("a title request does not disturb the chat's held call or its Vibe session", async () => {
    const { store, saved } = memoryStore()
    const manager = sessions(store)
    try {
      await manager.run(request("ses_11", asked).value, new AbortController().signal)
      const title: LanguageModelV3StreamPart[] = []
      await manager.utility(
        {
          model: "m",
          prompt: [{ role: "system", content: "Write a title" }, user("Look up alpha")],
          emit: (part) => void title.push(part),
        },
        new AbortController().signal,
      )
      expect(title.some((part) => part.type === "text-delta")).toBe(true)
      expect(title.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      // the chat's step still finishes from its held call
      const out = request("ses_11", answered)
      await manager.run(out.value, new AbortController().signal)
      expect(out.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")).toBe(
        "got value-42 via m",
      )
      expect(saved.get("ses_11")?.replaced).toEqual([])
    } finally {
      await manager.close()
    }
  })

  test("tool results that come after an opencode restart are added to the same Vibe session, which keeps its cache", async () => {
    const first = await recorded()
    await first.manager.run(request("ses_12", asked).value, idleSignal())
    // opencode restarts while the call is held: nothing is held any more
    await first.manager.close()
    const restarted = await recorded()
    restarted.saved.set("ses_12", first.saved.get("ses_12")!)
    try {
      const out = request("ses_12", answered)
      await restarted.manager.run(out.value, idleSignal())
      expect(out.parts.at(-1)).toMatchObject({ type: "finish" })
      expect(restarted.saved.get("ses_12")).toMatchObject({
        vibeSessionId: first.saved.get("ses_12")!.vibeSessionId,
        replaced: [],
      })
      const message = (await restarted.turns()).at(-1)!.message.map((block) => block.text)
      expect(message[0]).toContain("The tool lookup returned: value-42")
      expect(message[1]).toStartWith("Continue the task")
    } finally {
      await restarted.manager.close()
    }
  })

  test("results of calls another model made mean Vibe missed its replies, so its session is replaced", async () => {
    const { manager, saved } = await recorded()
    try {
      await manager.run(request("ses_1", asked).value, idleSignal())
      await manager.idle("ses_1")
      const other: LanguageModelV3Prompt = [
        ...answered,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "other-1", toolName: "lookup", input: { key: "beta" } }],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "other-1", toolName: "lookup", output: { type: "text", value: "v" } },
          ],
        },
      ]
      await manager.run(request("ses_1", other).value, idleSignal())
      expect(saved.get("ses_1")?.replaced).toHaveLength(1)
    } finally {
      await manager.close()
    }
  })

  test("the same tools in another order, or with other key order in a schema, reach Vibe the same", async () => {
    const log = join(await mkdtemp(join(tmpdir(), "fake-vibe-")), "tools.log")
    const { manager, children } = await recorded("ok", { FAKE_VIBE_TOOLS_LOG: log })
    const other: LanguageModelV3FunctionTool = {
      ...lookup,
      name: "another",
      inputSchema: { type: "object", properties: { b: { type: "string" }, a: { type: "string" } } },
    }
    const swapped: LanguageModelV3FunctionTool = {
      ...other,
      inputSchema: { properties: { a: { type: "string" }, b: { type: "string" } }, type: "object" },
    }
    try {
      await manager.run({ ...request("ses_1", asked).value, tools: [lookup, other] }, idleSignal())
      // Its call is held, so the second session needs a process of its own
      await manager.run({ ...request("ses_2", asked).value, tools: [swapped, lookup] }, idleSignal())
      expect(children).toHaveLength(2)
      const [one, two] = (await Bun.file(log).text()).trim().split("\n")
      expect(one).toBe(two!)
    } finally {
      await manager.close()
    }
  })

  test("a steer counts as seen, so the next message does not replace the Vibe session", async () => {
    const { store, saved } = memoryStore()
    const manager = sessions(store)
    try {
      await manager.run(request("ses_13", asked).value, new AbortController().signal)
      const steered: LanguageModelV3Prompt = [...answered, user("also be brief")]
      await manager.run(request("ses_13", steered).value, new AbortController().signal)
      expect(saved.get("ses_13")).toMatchObject({ userSeen: 2, replaced: [] })
    } finally {
      await manager.close()
    }
  })

  test("an image a tool returned reaches Vibe before the tool result does", async () => {
    const log = join(await mkdtemp(join(tmpdir(), "fake-vibe-")), "order.log")
    process.env.FAKE_VIBE_ORDER_LOG = log
    const manager = sessions(memoryStore().store)
    try {
      await manager.run(request("ses_image", asked).value, new AbortController().signal)
      // How opencode hands over a tool's image: in a user message after the tool message
      const image: LanguageModelV3Prompt = [
        ...answered,
        { role: "user", content: [{ type: "file", mediaType: "image/png", data: "aGk=" }] },
      ]
      await manager.run(request("ses_image", image).value, new AbortController().signal)
      const lines = (await Bun.file(log).text()).trim().split("\n")
      expect(lines.filter((line) => line === "steer" || line === "answered")).toEqual(["steer", "answered"])
    } finally {
      delete process.env.FAKE_VIBE_ORDER_LOG
      await manager.close()
    }
  })

  test("usage totals survive a restart, so the first step after it does not count the whole session again", async () => {
    const { store, saved } = memoryStore()
    const first = sessions(store)
    await first.run(request("ses_14", asked).value, new AbortController().signal)
    await first.run(request("ses_14", answered).value, new AbortController().signal)
    await first.close()
    expect(saved.get("ses_14")?.totals).toMatchObject({ prompt: 220, completion: 25 })
  })

  test("a compaction Vibe made is remembered across an opencode restart, before its Vibe turn even ends", async () => {
    const { store, saved } = memoryStore()
    const first = sessions(store, undefined, "compact")
    await first.run(request("ses_15", asked).value, new AbortController().signal)
    await first.run(request("ses_15", answered).value, new AbortController().signal)
    await first.close()
    expect(saved.get("ses_15")?.compacted).toBe(true)
    // a new opencode reads the flag from the store, so it replaces the diverged Vibe session
    const restarted = sessions(store)
    try {
      const next: LanguageModelV3Prompt = [
        ...answered,
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        user("again"),
      ]
      await restarted.run(request("ses_15", next).value, new AbortController().signal)
      expect(saved.get("ses_15")).toMatchObject({ replaced: ["sess-1"], compacted: false })
    } finally {
      await restarted.close()
    }
  })

  test("a changing output limit does not restart the Vibe process, but a changed timeout does", async () => {
    const { store } = memoryStore()
    const launches: Record<string, string>[] = []
    const manager = VibeSessions.make({
      executable: () => process.execPath,
      env: async (options) => {
        const env = {
          ...process.env,
          FAKE_VIBE_MODE: "ok",
          SEEN_MAX: String(options.maxOutputTokens),
          SEEN_HEADER: String(options.timeouts?.headerMs),
        }
        launches.push(env as Record<string, string>)
        return env as Record<string, string>
      },
      cwd: process.cwd(),
      store,
      clientVersion: "test",
      spawn: (executable, args, options) =>
        spawn(executable, [fake, ...args], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] }),
    })
    try {
      const one = request("ses_16", asked)
      await manager.run(
        { ...one.value, maxOutputTokens: 8000, timeouts: { headerMs: 300_000 } },
        new AbortController().signal,
      )
      await manager.run(
        { ...request("ses_16", answered).value, maxOutputTokens: 4000, timeouts: { headerMs: 300_000 } },
        new AbortController().signal,
      )
      expect(launches).toHaveLength(1)
      const next: LanguageModelV3Prompt = [
        ...answered,
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        user("again"),
      ]
      await manager.run(
        { ...request("ses_16", next).value, maxOutputTokens: 2000, timeouts: { headerMs: 60_000 } },
        new AbortController().signal,
      )
      expect(launches).toHaveLength(2)
      expect(launches[1]!.SEEN_HEADER).toBe("60000")
    } finally {
      await manager.close()
    }
  }, 20_000)

  test("a message that is only an image still counts as a message", async () => {
    const { store } = memoryStore()
    const manager = sessions(store)
    try {
      const png = new Uint8Array([137, 80, 78, 71])
      const prompt: LanguageModelV3Prompt = [
        system,
        { role: "user", content: [{ type: "file", mediaType: "image/png", data: png }] },
      ]
      const out = request("ses_17", prompt)
      await manager.run(out.value, new AbortController().signal)
      expect(out.parts.some((part) => part.type === "tool-call")).toBe(true)
    } finally {
      await manager.close()
    }
  })

  test("a step with no tools (the step limit) answers the held call on the same process instead of restarting", async () => {
    const { store, saved } = memoryStore()
    const manager = sessions(store)
    try {
      await manager.run(request("ses_18", asked).value, new AbortController().signal)
      const out = request("ses_18", answered)
      await manager.run({ ...out.value, tools: [] }, new AbortController().signal)
      expect(out.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")).toBe(
        "got value-42 via m",
      )
      // no replacement Vibe session
      expect(saved.get("ses_18")?.replaced).toEqual([])
    } finally {
      await manager.close()
    }
  })

  test("a missing Vibe fails with how to install it", async () => {
    const { store } = memoryStore()
    const manager = VibeSessions.make({
      executable: () => undefined,
      env: async () => ({}),
      cwd: process.cwd(),
      store,
      clientVersion: "test",
    })
    await expect(manager.run(request("ses_4", asked).value, new AbortController().signal)).rejects.toThrow(
      "not installed",
    )
  })

  // Runs steps against a fake that tells sessions apart and records what each Vibe turn was given
  async function recorded(mode = "ok", extra: Record<string, string> = {}) {
    const log = join(await mkdtemp(join(tmpdir(), "fake-vibe-")), "order.log")
    const { store, saved } = memoryStore()
    const children: ChildProcess[] = []
    const manager = VibeSessions.make({
      executable: () => process.execPath,
      env: async () =>
        ({ ...process.env, FAKE_VIBE_MODE: mode, FAKE_VIBE_UNIQUE: "1", FAKE_VIBE_ORDER_LOG: log, ...extra }) as Record<
          string,
          string
        >,
      cwd: process.cwd(),
      store,
      clientVersion: "test",
      spawn: (executable, args, options) => {
        const child = spawn(executable, [fake, ...args], {
          env: options.env,
          cwd: options.cwd,
          stdio: ["pipe", "pipe", "pipe"],
        })
        children.push(child)
        return child
      },
    })
    const lines = async () => ((await Bun.file(log).exists()) ? (await Bun.file(log).text()).trim().split("\n") : [])
    const turns = async () =>
      (await lines())
        .filter((line) => line.startsWith("turn "))
        .map((line) => JSON.parse(line.slice(5)) as { session: string; prompt: string; message: { text: string }[] })
    return { manager, saved, children, lines, turns }
  }
  const said = (text: string): LanguageModelV3Message => ({ role: "assistant", content: [{ type: "text", text }] })
  const idleSignal = () => new AbortController().signal

  test("a changed system prompt applies to the same Vibe session without starting a process", async () => {
    const { manager, saved, children, turns } = await recorded()
    try {
      await manager.run(request("ses_1", asked).value, idleSignal())
      await manager.run(request("ses_1", answered).value, idleSignal())
      const vibe = saved.get("ses_1")!.vibeSessionId
      const next: LanguageModelV3Prompt = [
        { role: "system", content: "You are a pirate." },
        ...answered.slice(1),
        said("ok"),
        user("again"),
      ]
      await manager.run(request("ses_1", next).value, idleSignal())
      expect(children).toHaveLength(1)
      expect(saved.get("ses_1")).toMatchObject({ vibeSessionId: vibe, replaced: [] })
      const last = (await turns()).at(-1)!
      expect(last.session).toBe(vibe)
      expect(last.prompt).toStartWith("You are a pirate.")
    } finally {
      await manager.close()
    }
  })

  test("two messages queued together continue the Vibe session, and only the ones it lacks are sent", async () => {
    const { manager, saved, turns } = await recorded()
    try {
      await manager.run(request("ses_1", asked).value, idleSignal())
      await manager.run(request("ses_1", answered).value, idleSignal())
      const queued: LanguageModelV3Prompt = [...answered, said("ok"), user("one"), user("two")]
      await manager.run(request("ses_1", queued).value, idleSignal())
      expect((await turns()).at(-1)!.message.map((block) => block.text)).toEqual(["one", "two"])
      // That Vibe turn is interrupted before a reply, so the next prompt still has both without an answer
      await manager.idle("ses_1")
      await manager.run(request("ses_1", [...queued, user("three")]).value, idleSignal())
      expect((await turns()).at(-1)!.message.map((block) => block.text)).toEqual(["three"])
      expect(saved.get("ses_1")).toMatchObject({ replaced: [], userSeen: 4 })
    } finally {
      await manager.close()
    }
  })

  test("a compaction that leaves the same number of user messages still replaces the Vibe session", async () => {
    const { manager, saved, turns } = await recorded()
    try {
      await manager.run(request("ses_1", asked).value, idleSignal())
      await manager.run(request("ses_1", answered).value, idleSignal())
      const vibe = saved.get("ses_1")!.vibeSessionId
      // One user message seen, and the compacted history has one before the new one
      const compacted: LanguageModelV3Prompt = [
        system,
        user("<conversation-checkpoint>summary</conversation-checkpoint>"),
        said("ok"),
        user("go on"),
      ]
      await manager.run(request("ses_1", compacted).value, idleSignal())
      expect((await turns()).at(-1)!.session).not.toBe(vibe)
      expect(saved.get("ses_1")).toMatchObject({ replaced: [vibe], userSeen: 2 })
      // The old one is deleted once the session is idle
      await manager.idle("ses_1")
      expect(saved.get("ses_1")?.replaced).toEqual([])
    } finally {
      await manager.close()
    }
  })

  test("a Vibe session that is gone is replaced from opencode's history instead of failing every message", async () => {
    const first = await recorded()
    await first.manager.run(request("ses_1", asked).value, idleSignal())
    await first.manager.run(request("ses_1", answered).value, idleSignal())
    await first.manager.close()
    const after = await recorded("lost-session")
    after.saved.set("ses_1", first.saved.get("ses_1")!)
    try {
      const out = request("ses_1", [...answered, said("ok"), user("again")])
      await after.manager.run(out.value, idleSignal())
      expect(out.parts.some((part) => part.type === "tool-call")).toBe(true)
      expect(after.saved.get("ses_1")?.replaced).toEqual([first.saved.get("ses_1")!.vibeSessionId])
    } finally {
      await after.manager.close()
    }
  })

  test("a tool result Vibe never got is added in front of the message that follows it", async () => {
    const { manager, saved, turns } = await recorded()
    try {
      await manager.run(request("ses_1", asked).value, idleSignal())
      // The tool finished, but opencode stopped before the next step could hand its result over
      await manager.idle("ses_1")
      await manager.run(request("ses_1", [...answered, user("go on")]).value, idleSignal())
      expect(saved.get("ses_1")?.replaced).toEqual([])
      const message = (await turns()).at(-1)!.message.map((block) => block.text)
      expect(message[0]).toContain("The tool lookup returned: value-42")
      expect(message.slice(1)).toEqual(["go on"])
    } finally {
      await manager.close()
    }
  })

  test("deleting a session deletes the Vibe session its process has open", async () => {
    const { manager, saved, lines } = await recorded()
    try {
      await manager.run(request("ses_1", asked).value, idleSignal())
      await manager.run(request("ses_1", answered).value, idleSignal())
      const vibe = saved.get("ses_1")!.vibeSessionId
      await manager.remove("ses_1")
      expect(await lines()).toContain(`delete ${vibe}`)
      expect(saved.has("ses_1")).toBe(false)
    } finally {
      await manager.close()
    }
  })

  test("an abort while Vibe starts the turn still interrupts it", async () => {
    const { manager, lines } = await recorded("endless")
    try {
      const abort = new AbortController()
      const running = manager.run(request("ses_1", asked).value, abort.signal)
      while (!(await lines()).some((line) => line.startsWith("turn "))) await Bun.sleep(5)
      abort.abort()
      await running
      expect(await lines()).toContain("interrupt")
    } finally {
      await manager.close()
    }
  })

  test("an aborted step does not hand its tool results to the model", async () => {
    const { manager, lines } = await recorded()
    try {
      await manager.run(request("ses_1", asked).value, idleSignal())
      await expect(manager.run(request("ses_1", answered).value, AbortSignal.abort())).rejects.toThrow("Aborted")
      expect(await lines()).not.toContain("answered")
    } finally {
      await manager.close()
    }
  })

  test("an idle event does not release the calls of a step asked for right after it", async () => {
    const { manager, saved } = await recorded()
    try {
      await manager.run(request("ses_1", asked).value, idleSignal())
      const out = request("ses_1", answered)
      await Promise.all([manager.idle("ses_1"), manager.run(out.value, idleSignal())])
      const text = out.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")
      expect(text).toBe("got value-42 via m")
      expect(saved.get("ses_1")?.replaced).toEqual([])
    } finally {
      await manager.close()
    }
  })

  test("a failed step leaves no rejection behind when its process stops later", async () => {
    const seen: unknown[] = []
    const listen = (cause: unknown) => void seen.push(cause)
    process.on("unhandledRejection", listen)
    const { manager } = await recorded("refuse-turn")
    try {
      await expect(manager.run(request("ses_1", asked).value, idleSignal())).rejects.toThrow("no turn")
      await manager.close()
      await Bun.sleep(50)
      expect(seen).toEqual([])
    } finally {
      process.off("unhandledRejection", listen)
      await manager.close()
    }
  })

  test("a result is measured as JSON, as Vibe does, so line breaks, quotes and color codes count more", () => {
    const size = (text: string) => JSON.stringify(text).length
    const plain = "a".repeat(14_900)
    expect(VibeSessions.fit(plain)).toBe(plain)
    for (const text of ["\n".repeat(8_100), "\u001b[0m".repeat(2_500), 'x"\n'.repeat(20_000), "é\n".repeat(6_000)]) {
      const out = VibeSessions.fit(text)
      expect(size(out)).toBeLessThanOrEqual(VibeSessions.MAX_RESULT_JSON_CHARS)
      expect(size(out)).toBeGreaterThan(9_000)
      expect(out).toContain("narrower request")
      const [, total, shown, omitted] = /has (\d+) characters and only (\d+) are shown, so (\d+)/.exec(out)!.map(Number)
      expect(total).toBe(text.length)
      expect(shown! + omitted!).toBe(total!)
    }
  })

  test("half a character at the cut does not reach Vibe, which cannot encode it", () => {
    expect(VibeSessions.fit("a".repeat(7_999) + "😀" + "b".repeat(20_000)).isWellFormed()).toBe(true)
  })
})
