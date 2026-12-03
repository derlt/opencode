import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import type {
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { VibeSessions } from "@opencode/core/plugin/provider/mistral-vibe/vibe/session"

const fake = new URL("./lib/fake-vibe.ts", import.meta.url).pathname
const signal = () => new AbortController().signal

const lookup: LanguageModelV3FunctionTool = {
  type: "function",
  name: "lookup",
  description: "Look up a value",
  inputSchema: { type: "object", properties: { key: { type: "string" } } },
}
const other: LanguageModelV3FunctionTool = { ...lookup, name: "other", description: "Another tool" }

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

function request(sessionID: string, prompt: LanguageModelV3Prompt, tools = [lookup]) {
  const parts: LanguageModelV3StreamPart[] = []
  return {
    parts,
    value: { sessionID, model: "m", prompt, tools, emit: (part: LanguageModelV3StreamPart) => void parts.push(part) },
  }
}

// A manager whose Vibe processes are counted: `children` has every process ever started
function pool(
  options: {
    maxProcesses?: number
    warmMs?: number
    env?: (input: { readonly maxOutputTokens?: number }) => Promise<Record<string, string>>
  } = {},
) {
  const children: ChildProcess[] = []
  const saved = new Map<string, VibeSessions.Saved>()
  const manager = VibeSessions.make({
    executable: () => process.execPath,
    env: async () => ({ ...process.env, FAKE_VIBE_MODE: "ok" }) as Record<string, string>,
    cwd: process.cwd(),
    clientVersion: "test",
    ...options,
    store: {
      get: async (id) => saved.get(id),
      set: async (id, value) => void saved.set(id, value),
      remove: async (id) => void saved.delete(id),
    },
    spawn: (executable, args, spawnOptions) => {
      const child = spawn(executable, [fake, ...args], {
        env: spawnOptions.env,
        cwd: spawnOptions.cwd,
        stdio: ["pipe", "pipe", "pipe"],
      })
      children.push(child)
      return child
    },
  })
  const running = (child: ChildProcess | undefined) =>
    child !== undefined && child.exitCode === null && child.signalCode === null
  return { manager, children, running, alive: () => children.filter(running).length }
}

async function until(done: () => boolean, ms = 5_000) {
  const end = performance.now() + ms
  while (!done() && performance.now() < end) await Bun.sleep(20)
  expect(done()).toBe(true)
}

describe("Vibe process pool", () => {
  test("a process started ahead of a step is the one the step uses", async () => {
    const { manager, children } = pool()
    try {
      // The settings of a first step are what a warm process copies
      await manager.run(request("ses_a", asked).value, signal())
      await manager.idle("ses_a")
      expect(children).toHaveLength(1)

      await manager.prewarm("ses_b")
      expect(children).toHaveLength(2)

      const out = request("ses_b", asked)
      await manager.run(out.value, signal())
      expect(children).toHaveLength(2)
      expect(out.parts.some((part) => part.type === "tool-call")).toBe(true)
    } finally {
      await manager.close()
    }
  })

  test("it starts nothing before a first step, or for a session that already has a process", async () => {
    const { manager, children } = pool()
    try {
      await manager.prewarm("ses_a")
      expect(children).toHaveLength(0)

      await manager.run(request("ses_a", asked).value, signal())
      await manager.prewarm("ses_a")
      expect(children).toHaveLength(1)
    } finally {
      await manager.close()
    }
  })

  test("it starts only one, and never stops a session's process to make room for a guess", async () => {
    const full = pool({ maxProcesses: 1 })
    try {
      await full.manager.run(request("ses_a", asked).value, signal())
      await full.manager.idle("ses_a")
      await full.manager.prewarm("ses_b")
      expect(full.children).toHaveLength(1)
      expect(full.alive()).toBe(1)
    } finally {
      await full.manager.close()
    }

    const roomy = pool()
    try {
      await roomy.manager.run(request("ses_a", asked).value, signal())
      await roomy.manager.idle("ses_a")
      await Promise.all([roomy.manager.prewarm("ses_b"), roomy.manager.prewarm("ses_c")])
      expect(roomy.children).toHaveLength(2)
    } finally {
      await roomy.manager.close()
    }
  })

  test("a warm process started with other tools is not used, and stops with its time", async () => {
    const { manager, children, running } = pool({ warmMs: 300 })
    try {
      await manager.run(request("ses_a", asked).value, signal())
      await manager.idle("ses_a")
      await manager.prewarm("ses_b")
      expect(children).toHaveLength(2)

      const out = request("ses_b", asked, [lookup, other])
      await manager.run(out.value, signal())
      expect(children).toHaveLength(3)
      await until(() => !running(children[1]))
      expect(out.parts.some((part) => part.type === "tool-call")).toBe(true)
    } finally {
      await manager.close()
    }
  })

  test("a warm process nobody uses stops after its time", async () => {
    const { manager, children, running } = pool({ warmMs: 80 })
    try {
      await manager.run(request("ses_a", asked).value, signal())
      await manager.idle("ses_a")
      await manager.prewarm("ses_b")
      expect(running(children[1])).toBe(true)
      await until(() => !running(children[1]))
      // The session that ran keeps its own, which the short time does not apply to
      expect(running(children[0])).toBe(true)
    } finally {
      await manager.close()
    }
  })

  test("past the limit, the idle session used longest ago gives up its process, and resumes in a new one", async () => {
    const { manager, children, running, alive } = pool({ maxProcesses: 2 })
    try {
      for (const id of ["ses_1", "ses_2"]) {
        await manager.run(request(id, asked).value, signal())
        await manager.idle(id)
      }
      expect(alive()).toBe(2)

      await manager.run(request("ses_3", asked).value, signal())
      await until(() => !running(children[0]))
      expect(running(children[1])).toBe(true)
      expect(children).toHaveLength(3)

      // ses_1 comes back: ses_2 was used longest ago now
      await manager.idle("ses_3")
      const back = request("ses_1", asked)
      await manager.run(back.value, signal())
      expect(back.parts.some((part) => part.type === "tool-call")).toBe(true)
      await until(() => !running(children[1]))
      expect(alive()).toBe(2)
    } finally {
      await manager.close()
    }
  })

  test("a session holding a call keeps its process even when that leaves the pool over its limit", async () => {
    const { manager, children, running } = pool({ maxProcesses: 1 })
    try {
      // The first step ends on a held tool call: the session is mid-task
      await manager.run(request("ses_1", asked).value, signal())
      await manager.run(request("ses_2", asked).value, signal())
      expect(children).toHaveLength(2)
      expect(running(children[0])).toBe(true)

      // Its call is still answerable
      const finish = request("ses_1", answered)
      await manager.run(finish.value, signal())
      expect(finish.parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("")).toBe(
        "got value-42 via m",
      )
    } finally {
      await manager.close()
    }
  })

  test("a title and then a summary start one process between them, and a chat step does not take it", async () => {
    const { manager, children, running } = pool()
    const utility = (text: string) => {
      const parts: LanguageModelV3StreamPart[] = []
      return {
        parts,
        value: {
          model: "m",
          prompt: [system, user(text)],
          emit: (part: LanguageModelV3StreamPart) => void parts.push(part),
        },
      }
    }
    try {
      const title = utility("Name this chat")
      await manager.utility(title.value, signal())
      expect(title.parts.some((part) => part.type === "text-delta")).toBe(true)
      expect(running(children[0])).toBe(true)

      const summary = utility("Summarize it")
      await manager.utility(summary.value, signal())
      expect(children).toHaveLength(1)
      expect(summary.parts.some((part) => part.type === "text-delta")).toBe(true)

      // A chat step needs tools, which that process does not have, and it leaves that process for the next title
      const out = request("ses_a", asked)
      await manager.run(out.value, signal())
      expect(children).toHaveLength(2)
      expect(running(children[0])).toBe(true)
      expect(out.parts.some((part) => part.type === "tool-call")).toBe(true)

      await manager.utility(utility("Name it again").value, signal())
      expect(children).toHaveLength(2)
    } finally {
      await manager.close()
    }
  })

  test("a title and a prewarmed chat process do not stop each other", async () => {
    const { manager, children, running } = pool()
    const title = (text: string) => ({
      model: "m",
      prompt: [system, user(text)],
      emit: () => {},
    })
    try {
      await manager.run(request("ses_a", asked).value, signal())
      await manager.idle("ses_a")

      // A title before the new session's first step, and one after it was prewarmed
      await manager.utility(title("Name this chat"), signal())
      await manager.prewarm("ses_b")
      expect(children).toHaveLength(3)
      await manager.utility(title("Summarize it"), signal())
      expect(children).toHaveLength(3)

      await manager.run(request("ses_b", asked).value, signal())
      expect(children).toHaveLength(3)
      expect(running(children[1])).toBe(true)
      expect(running(children[2])).toBe(true)
    } finally {
      await manager.close()
    }
  })

  test("a prewarmed process carries no output limit from the step it copied", async () => {
    const limits: (string | undefined)[] = []
    const { manager } = pool({
      env: async (input) => {
        limits.push(input.maxOutputTokens === undefined ? undefined : String(input.maxOutputTokens))
        return { ...process.env, FAKE_VIBE_MODE: "ok" } as Record<string, string>
      },
    })
    try {
      await manager.run({ ...request("ses_a", asked).value, maxOutputTokens: 1_024 }, signal())
      await manager.idle("ses_a")
      await manager.prewarm("ses_b")
      expect(limits).toEqual(["1024", undefined])
    } finally {
      await manager.close()
    }
  })

  test("processes being started count toward the pool, and prewarm waits for none of them", async () => {
    const { manager, children } = pool({ maxProcesses: 2 })
    try {
      await manager.run(request("ses_a", asked).value, signal())
      await manager.idle("ses_a")
      // Two starts at once: the second sees the first and makes the idle session give way
      await Promise.all([
        manager.run(request("ses_b", asked).value, signal()),
        manager.run(request("ses_c", asked).value, signal()),
      ])
      expect(children.filter((child) => child.exitCode === null && child.signalCode === null).length).toBeLessThanOrEqual(
        2,
      )
    } finally {
      await manager.close()
    }
  })

  test("closing stops the warm process too", async () => {
    const { manager, alive } = pool()
    await manager.run(request("ses_a", asked).value, signal())
    await manager.idle("ses_a")
    await manager.prewarm("ses_b")
    expect(alive()).toBe(2)
    await manager.close()
    await until(() => alive() === 0)
  })
})
