// A stand-in for `vibe-app-server --agent-socket PATH`. It speaks the wire protocol recorded from Vibe 3.2.0 (see fixtures/): it
// connects to opencode's socket for `agent/initialize`, answers stdio JSON-RPC, and for each turn makes one
// `opencode.lookup` call on the socket before answering. Run it with `bun fake-vibe.ts --agent-socket PATH`.
import { appendFileSync } from "node:fs"
import { createConnection } from "node:net"
import { createInterface } from "node:readline"
import { VibeProbe } from "@opencode/core/plugin/provider/mistral-vibe/vibe/probe"

const socketPath = process.argv[process.argv.indexOf("--agent-socket") + 1]!
const mode = process.env.FAKE_VIBE_MODE ?? "ok"
// What the handshake and `initialize` report. Tests pick a release to stand in for.
const version = process.env.FAKE_VIBE_VERSION ?? "3.2.0"

type Reply = Record<string, unknown>

const socketRequest = (message: Reply) =>
  new Promise<Reply>((resolve, reject) => {
    const connection = createConnection(socketPath)
    let buffer = ""
    connection.setEncoding("utf8")
    connection.on("connect", () => connection.write(JSON.stringify(message) + "\n"))
    connection.on("data", (chunk: string) => {
      buffer += chunk
      if (buffer.includes("\n")) resolve(JSON.parse(buffer.split("\n")[0]!))
    })
    connection.on("end", () => buffer || reject(new Error("closed")))
    connection.on("error", reject)
  })

const write = (message: Reply) => process.stdout.write(JSON.stringify(message) + "\n")
let eventId = 0
const notify = (method: string, params: Reply) =>
  write({ jsonrpc: "2.0", method, params: { eventId: ++eventId, sessionId: attached, ...params } })

const handshake = await socketRequest({
  jsonrpc: "2.0",
  id: 1,
  method: "agent/initialize",
  params: { protocolVersion: mode === "bad-handshake" ? 3 : 2, vibeVersion: version },
})
if (handshake.error) process.exit(3)
if (process.env.FAKE_VIBE_TOOLS_LOG)
  appendFileSync(process.env.FAKE_VIBE_TOOLS_LOG, JSON.stringify((handshake.result as Reply).tools) + "\n")
// A process offered no tools (a title or summary) has nothing to call, as in the real Vibe
const noTools = ((handshake.result as Reply | undefined)?.tools as unknown[] | undefined)?.length === 0

// Makes the prompts of this many times the usual size
const scale = Number(process.env.FAKE_VIBE_TOKENS ?? 1)
const stats = (calls: number, prompt: number, completion: number) =>
  notify("session/statsUpdated", {
    stats: {
      modelCalls: calls,
      sessionPromptTokens: prompt * scale,
      sessionCompletionTokens: completion,
      sessionCachedTokens: 0,
      contextTokens: prompt * scale,
    },
  })

let turns = 0
let polls = 0
// Set by the provider for account sign-in only
const account = process.env.VIBE_CLI_OIDC_ENABLED === "1"
// Recorded for tests: the fake is a separate process, so a file is the only way out
const log = (line: string) => {
  if (process.env.FAKE_VIBE_ORDER_LOG) appendFileSync(process.env.FAKE_VIBE_ORDER_LOG, line + "\n")
}
let activeModel = "none"
let lastBlocks = ""
// Like the real server: no session method works until a session is started or resumed on this connection
let attached: string | undefined
let activePrompt: unknown
// Every session is `sess-1` unless a test needs to tell them apart
let started = 0
const sessionId = () => (process.env.FAKE_VIBE_UNIQUE ? `sess-${process.pid}-${++started}` : "sess-1")
const lines = createInterface({ input: process.stdin })
lines.on("line", async (line) => {
  const message = JSON.parse(line) as { id?: number; method: string; params: Reply }
  if (message.id === undefined) return
  const reply = (result: Reply) => write({ jsonrpc: "2.0", id: message.id, result })
  if (message.method === "initialize") {
    const entrypoint = (message.params.clientInfo as Reply).entrypoint
    // The real server lends the account sign-in only to its own entrypoints
    const oidc = account && entrypoint === "programmatic" && mode !== "no-account"
    return reply({ serverInfo: { version }, cliAuthMechanism: oidc ? "oidc" : "api_key" })
  }
  if (message.method === "setup/oidc-start") return reply({ attemptId: "attempt-1", flow: message.params.flow })
  if (message.method === "setup/oidc-poll") {
    polls += 1
    // As recorded: the code is not there on the first poll
    if (polls === 1) return reply({ status: "waiting" })
    if (polls < 4)
      return reply({
        status: "waiting",
        verificationUri: "https://auth.example/verify",
        verificationUriComplete: "https://auth.example/verify?user_code=ABCD",
        userCode: "ABCD",
        expiresIn: 600,
      })
    if (mode === "sign-in-failed") return reply({ status: "failed", detail: "The sign-in was denied" })
    return reply({ status: "completed" })
  }
  if (message.method === "config/read") {
    const models = [
      {
        name: "mistral-large-4-0",
        alias: "mistral-large-4-0",
        displayName: "Mistral Large 4",
        maxContextLength: 1048576,
        thinkingLevels: ["low", "medium", "high"],
        supportsImages: true,
      },
      {
        name: "glm-5.3",
        alias: "glm-5.3",
        displayName: "GLM 5.3",
        maxContextLength: 1048576,
        thinkingLevels: [],
        supportsImages: false,
      },
    ]
    // Like the real Vibe, which lists only its built-in models until it has an account's API key (recorded: 2 models
    // without a key, 6 with one)
    return reply({ config: { models: process.env.MISTRAL_API_KEY || account ? models : models.slice(0, 1) } })
  }
  if (message.method === "session/start" || message.method === "session/resume") {
    const agentConfig = (message.params.agentConfig ?? {}) as Reply
    // The real server forbids an `agentConfig` field it does not know (`extra="forbid"` in protocol.py). `todoPlan`,
    // off by default only from 3.2.2, is one a client must ask for on that release and omit before it.
    if (!VibeProbe.supported(version, VibeProbe.TODO_PLAN_VERSION) && "todoPlan" in agentConfig)
      return write({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: "invalid_params", message: "agentConfig.todoPlan: Extra inputs are not permitted" },
      })
    // Recorded for tests: the fake is a separate process, so a file is the only way out
    if (process.env.FAKE_VIBE_LOG)
      appendFileSync(
        process.env.FAKE_VIBE_LOG,
        JSON.stringify({ method: message.method, agentConfig, project: message.params.project }) + "\n",
      )
  }
  if (message.method === "session/start" && mode === "signed-out")
    return write({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: "unauthorized", message: "Missing MISTRAL_API_KEY environment variable for mistral provider" },
    })
  if (message.method === "session/start") {
    attached = sessionId()
    eventId = 0
    activePrompt = (message.params.agentConfig as Reply | undefined)?.systemPrompt
    activeModel = String(message.params.model ?? "default")
    return reply({ state: { session: { id: attached } } })
  }
  if (message.method === "session/resume") {
    // The real server rejects any field it does not know, such as `model`
    if ("model" in message.params || "reasoningEffort" in message.params)
      return write({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: "invalid_params", message: "Extra inputs are not permitted" },
      })
    if (mode === "lost-session")
      return write({ jsonrpc: "2.0", id: message.id, error: { code: "not_found", message: "Session not found" } })
    // Recorded from 3.2.9: resuming the session that is already open succeeds and ignores the new `agentConfig`
    if (attached !== message.params.sessionId)
      activePrompt = (message.params.agentConfig as Reply | undefined)?.systemPrompt
    attached = String(message.params.sessionId)
    // The real server carries its event numbers on after a resume (recorded: 1003, then 1004, ...)
    eventId = 1000
    return reply({ lastEventId: eventId, state: { session: { id: attached }, history: [] } })
  }
  if (message.method === "config/model/write") {
    activeModel = String(message.params.modelAlias)
    return reply({ runtime: { config: { activeModel: { alias: String(message.params.modelAlias) } } } })
  }
  if (message.method === "storage/sessions/delete") {
    // Recorded for tests: the fake is a separate process, so a file is the only way out
    if (process.env.FAKE_VIBE_DELETE_LOG)
      appendFileSync(process.env.FAKE_VIBE_DELETE_LOG, JSON.stringify(message.params.sessionIds) + "\n")
    // Recorded from 3.2.9: the session this process has open is kept
    const ids = message.params.sessionIds as string[]
    return reply({
      removed: ids.filter((id) => id !== attached),
      kept: ids.filter((id) => id === attached).map((id) => ({ id, reason: "in_use" })),
    })
  }
  if (message.method === "session/context/inject") {
    // The real server rejects a string here: `input` is a list of content blocks (protocol.py, ContextInjectParams)
    const input = message.params.input
    if (!Array.isArray(input))
      return write({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: "invalid_params", message: "input: Input should be a valid list" },
      })
    return reply({ entries: [] })
  }
  if (message.method === "turn/steer") log("steer")
  if (message.method === "session/delete") log(`delete ${String(message.params.sessionId)}`)
  if (message.method === "turn/interrupt" && mode === "endless") {
    log("interrupt")
    reply({})
    return notify("turn/completed", { turn: { id: "turn-1", status: "interrupted" } })
  }
  if (message.method === "turn/interrupt" || message.method === "turn/steer" || message.method === "session/delete")
    return reply({})
  if (!attached && ["turn/start", "config/model/write", "session/context/inject"].includes(message.method))
    return write({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: "conflict", message: "Start, resume, or continue a session before using this method" },
    })
  if (message.method === "turn/start") {
    if (mode === "refuse-turn")
      return write({ jsonrpc: "2.0", id: message.id, error: { code: "internal", message: "no turn" } })
    lastBlocks = JSON.stringify(message.params.message)
    log(`turn ${JSON.stringify({ session: attached, prompt: activePrompt, message: message.params.message })}`)
    if (mode === "endless") {
      // Slow to answer, so an abort can arrive before the client knows the turn's ID
      await Bun.sleep(200)
      return reply({ turn: { id: "turn-1", status: "in_progress" } })
    }
    reply({ turn: { id: "turn-1", status: "in_progress" } })
    turns += 1
    notify("turn/started", { turn: { id: "turn-1" } })
    if (noTools) {
      notify("history/entryAdded", {
        entry: {
          id: "assistant-1",
          type: "message",
          role: "assistant",
          generationStatus: "in_progress",
          content: [{ type: "text", text: `plain ${lastBlocks.length}` }],
        },
      })
      notify("history/entryUpdated", {
        entryId: "assistant-1",
        patch: [{ op: "replace", path: "/generationStatus", value: "completed" }],
      })
      stats(1, 10, 2)
      notify("turn/completed", { turn: { id: "turn-1", status: "completed" } })
      return
    }
    notify("history/entryAdded", {
      entry: {
        id: "effect-1",
        type: "effect",
        title: "opencode.lookup",
        toolCallId: "call-1",
        state: { status: "running" },
      },
    })
    stats(1, 100, 10)
    const answer = await socketRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        callbackId: "cb-1",
        name: "opencode.lookup",
        input: { key: "alpha" },
        toolCallId: "call-1",
        caller: { sessionId: attached },
      },
    })
    log("answered")
    const result = answer.result as Reply | undefined
    const output = result?.error ? `error: ${String((result.error as Reply).message)}` : result?.output
    notify("history/entryUpdated", {
      entryId: "effect-1",
      patch: [{ op: "replace", path: "/state/status", value: "completed" }],
    })
    // What Vibe's automatic compaction looks like (recorded in fixtures/s17-compaction.jsonl): a checkpoint entry, no session/compacted
    if (mode === "compact")
      notify("history/entryAdded", {
        entry: { id: "checkpoint-compaction-1", type: "checkpoint", kind: "compaction", message: "Compacting context" },
      })
    notify("history/entryAdded", {
      entry: {
        id: "assistant-1",
        type: "message",
        role: "assistant",
        generationStatus: "in_progress",
        content: [
          {
            type: "text",
            text: `got ${String(output)} via ${activeModel}${lastBlocks.includes('"image"') ? " with an image: " + lastBlocks : ""}`,
          },
        ],
      },
    })
    notify("history/entryUpdated", {
      entryId: "assistant-1",
      patch: [{ op: "replace", path: "/generationStatus", value: "completed" }],
    })
    stats(2, 220, 25)
    notify("turn/completed", { turn: { id: "turn-1", status: "completed" } })
    return
  }
  write({ jsonrpc: "2.0", id: message.id, error: { code: "method_not_found", message: message.method } })
})
lines.on("close", () => process.exit(0))
void turns
