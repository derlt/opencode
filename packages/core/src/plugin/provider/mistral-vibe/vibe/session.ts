export * as VibeSessions from "./session.js"

import type {
  LanguageModelV3FilePart,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3TextPart,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"
import { createHash } from "node:crypto"
import { ConvertVibeStream } from "../language-model/convert-vibe-stream.js"
import { VibeToolNames } from "../tools/names.js"
import { VibeProbe } from "./probe.js"
import { VibeProcess } from "./process.js"
import type { VibeSocket } from "./socket.js"

/**
 * How long an idle session keeps its Vibe process. A process costs about 200 MB, and starting one takes 5 to 7 seconds,
 * so the number of live processes is what is bounded (`MAX_PROCESSES`); this only frees them after a long absence.
 */
export const IDLE_MS = 30 * 60_000
/** A process that serves no session yet (started ahead of a step, or kept after a title) stops sooner. */
export const WARM_MS = 3 * 60_000
/** Live Vibe processes, idle ones included. The least recently used idle one stops to make room. A busy one never does. */
export const MAX_PROCESSES = 6
/** Warm processes kept at once: one for chat steps and one for titles and summaries. */
const MAX_WARM = 2

/**
 * Vibe saves a tool result of about 15,000 characters or more to a file and shows the model a 9,000-character excerpt
 * with instructions to read the file with `read_file` or `jq`, which are denied here. The model then loops: it tried
 * the denied tools and called the opencode tool again, sometimes four times at once, for 43 model calls. The
 * limit is fixed in Vibe. So opencode cuts a long result itself, below the limit, with guidance that works here.
 */
export const MAX_RESULT_CHARS = 12_000
const KEEP_HEAD = 8_000
const KEEP_TAIL = 3_000
const INTERRUPT_WAIT_MS = 10_000
const CONTINUE: readonly Block[] = [
  { type: "text", text: "Continue the task from where the conversation above left off." },
]

/** opencode's request timeouts in milliseconds, or `false` for none. Vibe has no way to switch a timeout off. */
export interface Timeouts {
  readonly headerMs?: number | false
  readonly chunkMs?: number | false
}

export interface Request {
  readonly sessionID: string
  readonly model: string
  readonly effort?: string
  readonly maxOutputTokens?: number
  readonly apiKey?: string
  readonly timeouts?: Timeouts
  readonly prompt: LanguageModelV3Prompt
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly emit: (part: LanguageModelV3StreamPart) => void
}

/** What survives a restart of opencode: the Vibe session to resume, and how much of opencode's history it has seen. */
export interface Saved {
  readonly vibeSessionId: string
  readonly userSeen: number
  /** Vibe sessions replaced by a resync, deleted with the opencode session. */
  readonly replaced: readonly string[]
  /** Vibe's running totals carry on after `session/resume`, so a step's usage needs the totals at its start. */
  readonly totals?: ConvertVibeStream.Totals
  /** Vibe compacted its own history, so its session no longer matches opencode's and must not be continued. */
  readonly compacted?: boolean
}

export interface Store {
  readonly get: (sessionID: string) => Promise<Saved | undefined>
  readonly set: (sessionID: string, saved: Saved) => Promise<void>
  readonly remove: (sessionID: string) => Promise<void>
}

/** A title, summary or compaction: standalone, with no tools, never part of the chat's Vibe session. */
export interface UtilityRequest {
  readonly model: string
  readonly apiKey?: string
  readonly timeouts?: Timeouts
  readonly prompt: LanguageModelV3Prompt
  readonly emit: (part: LanguageModelV3StreamPart) => void
}

export interface Dependencies {
  /** `OPENCODE_VIBE_PATH`, or `vibe-app-server` on PATH. */
  readonly executable: () => string | undefined
  readonly env: (options: {
    readonly apiKey?: string
    readonly maxOutputTokens?: number
    readonly timeouts?: Timeouts
  }) => Promise<Record<string, string>>
  readonly cwd: string
  readonly store: Store
  readonly clientVersion: string
  readonly spawn?: VibeProcess.Spawn
  readonly idleMs?: number
  readonly warmMs?: number
  readonly maxProcesses?: number
}

/** What a process is started with, and so what a step must match to reuse one that is already running. */
interface Launch {
  readonly tools: readonly VibeSocket.Tool[]
  readonly apiKey?: string
  readonly timeouts?: Timeouts
  readonly maxOutputTokens?: number
}

/** A running process that serves no session: started ahead of a step, or left by a title or summary. */
interface Warm {
  readonly process: VibeProcess.Interface
  readonly key: string
  readonly timer: ReturnType<typeof setTimeout>
}

export interface Interface {
  readonly run: (request: Request, signal: AbortSignal) => Promise<void>
  /** Runs the request in a throwaway Vibe session in its own process, then deletes the session. */
  readonly utility: (request: UtilityRequest, signal: AbortSignal) => Promise<void>
  /**
   * Starts a process ahead of the session's next step, with the settings of the latest step, so the step skips the 4
   * seconds of starting it. Does nothing before a first step, when the session has a process, when one is already
   * warm, or when the pool is full: a guess never stops a session's process.
   */
  readonly prewarm: (sessionID: string) => Promise<void>
  /** opencode stopped running the session: answer held calls, interrupt, start the idle timer. */
  readonly idle: (sessionID: string) => Promise<void>
  /** The opencode session was deleted. */
  readonly remove: (sessionID: string) => Promise<void>
  readonly close: () => Promise<void>
}

interface Live {
  process?: VibeProcess.Interface
  /** Fingerprint of the settings fixed at process start (tools, system prompt, key, timeouts). */
  launch?: string
  vibeSessionId?: string
  /** The model and effort the Vibe session runs with now. */
  model?: string
  effort?: string
  turnId?: string
  userSeen: number
  /** Vibe compacted its own history during this Vibe turn, so it no longer matches opencode's. */
  compacted?: boolean
  replaced: string[]
  held: Map<string, VibeSocket.Call>
  /** Steps queued or running, so the idle timer never stops a process that is in use. */
  active: number
  totals: ConvertVibeStream.Totals
  watermark: number
  timer?: ReturnType<typeof setTimeout>
  /** When the session last used its process, as a tick of `make`'s counter, so the pool stops the oldest idle one. */
  used: number
  // One step at a time per opencode session
  queue: Promise<unknown>
}

export function make(deps: Dependencies): Interface {
  const lives = new Map<string, Live>()
  const maxProcesses = deps.maxProcesses ?? MAX_PROCESSES
  let ticks = 0
  // The settings of the latest chat step, which a warm process copies
  let latest: Launch | undefined
  // Processes serving no session: at most one per kind (chat tools, no tools), so a title never costs a chat's warm one
  let warm: Warm[] = []
  // A warm process being started, so a step that arrives meanwhile waits for it instead of starting a second one
  let warming: Promise<void> | undefined
  let warmingKey: string | undefined
  // Processes being started, and those running a title or summary: they count toward the pool but belong to no session
  let starting = 0
  let detached = 0

  const live = async (sessionID: string) => {
    const known = lives.get(sessionID)
    if (known) return known
    const saved = await deps.store.get(sessionID)
    const created: Live = {
      vibeSessionId: saved?.vibeSessionId,
      userSeen: saved?.userSeen ?? 0,
      compacted: saved?.compacted,
      replaced: [...(saved?.replaced ?? [])],
      held: new Map(),
      active: 0,
      totals: saved?.totals ?? ConvertVibeStream.EMPTY_TOTALS,
      watermark: 0,
      used: 0,
      queue: Promise.resolve(),
    }
    // Another caller may have created it while the store was read
    return lives.get(sessionID) ?? (lives.set(sessionID, created), created)
  }

  const save = (sessionID: string, state: Live) =>
    state.vibeSessionId
      ? deps.store.set(sessionID, {
          vibeSessionId: state.vibeSessionId,
          userSeen: state.userSeen,
          replaced: state.replaced,
          totals: state.totals,
          compacted: state.compacted,
        })
      : Promise.resolve()

  const stopProcess = async (state: Live) => {
    const current = state.process
    state.process = undefined
    state.launch = undefined
    state.turnId = undefined
    state.model = undefined
    state.effort = undefined
    if (state.timer) clearTimeout(state.timer)
    state.timer = undefined
    if (current) await current.stop()
  }

  const processKey = (launch: Launch) =>
    fingerprint({ tools: launch.tools, key: launch.apiKey, timeouts: launch.timeouts })

  const liveProcesses = () =>
    [...lives.values()].filter((state) => state.process).length + warm.length + starting + detached

  const dropWarm = (current: Warm) => {
    warm = warm.filter((item) => item !== current)
    clearTimeout(current.timer)
    return current.process.stop().catch(() => undefined)
  }

  // A newer process of the same kind replaces the older one
  const keepWarm = (process: VibeProcess.Interface, key: string) => {
    warm.filter((item) => item.key === key).forEach((item) => void dropWarm(item))
    while (warm.length >= MAX_WARM) void dropWarm(warm[0]!)
    const timer = setTimeout(() => {
      if (warm.includes(entry)) void dropWarm(entry)
    }, deps.warmMs ?? WARM_MS)
    timer.unref()
    const entry: Warm = { process, key, timer }
    warm.push(entry)
    void process.exited.then(() => {
      if (!warm.includes(entry)) return
      clearTimeout(timer)
      warm = warm.filter((item) => item !== entry)
    })
  }

  // The warm process started with what the caller needs. Others stay: they serve their own kind, or the pool or their
  // timer stops them.
  const takeWarm = async (key: string) => {
    if (warmingKey === key) await warming
    const current = warm.find((item) => item.key === key)
    if (!current) return undefined
    warm = warm.filter((item) => item !== current)
    clearTimeout(current.timer)
    return current.process
  }

  // Stops idle processes, least recently used first, until there is room for one more. A session with a step queued,
  // running or holding calls keeps its process even when that leaves the pool over its limit. The stopped session
  // resumes in a new process at its next step.
  const makeRoom = () => {
    while (liveProcesses() >= maxProcesses) {
      const spare = warm[0]
      if (spare) {
        void dropWarm(spare)
        continue
      }
      const oldest = [...lives.values()]
        .filter((state) => state.process && state.active === 0 && state.held.size === 0)
        .sort((a, b) => a.used - b.used)[0]
      if (!oldest) return
      void stopProcess(oldest)
    }
  }

  const spawnProcess = async (launch: Launch) => {
    starting += 1
    try {
      const executable = deps.executable()
      if (!executable) throw new Error("Vibe is not installed. Install it with `uv tool install mistral-vibe`.")
      return await VibeProcess.start({
        executable,
        env: await deps.env({
          apiKey: launch.apiKey,
          maxOutputTokens: launch.maxOutputTokens,
          timeouts: launch.timeouts,
        }),
        cwd: deps.cwd,
        tools: launch.tools,
        clientVersion: deps.clientVersion,
        spawn: deps.spawn,
      })
    } finally {
      starting -= 1
    }
  }

  const prewarm = async (sessionID: string) => {
    if (!latest) return
    // No output limit: the latest step's is fitted to its own context, and the output limit is not part of the key, so
    // a new session would inherit it (as small as 1,024 tokens)
    const launch: Launch = { ...latest, maxOutputTokens: undefined }
    const key = processKey(launch)
    if (warming || warm.some((item) => item.key === key)) return
    if (lives.get(sessionID)?.process) return
    if (liveProcesses() >= maxProcesses) return
    // A failure here is not the user's: the step that needs a process reports it
    warmingKey = key
    warming = spawnProcess(launch)
      .then((process) => keepWarm(process, key))
      .catch(() => undefined)
      .finally(() => {
        warming = undefined
        warmingKey = undefined
      })
    await warming
  }

  // Held calls nobody will answer: Vibe reads an error and ends or carries on, and the next turn starts clean.
  const releaseHeld = async (state: Live, reason: string) => {
    const calls = [...state.held.values()]
    state.held.clear()
    calls.forEach((call) => call.answer({ error: { message: reason } }))
    if (calls.length === 0 || !state.process || !state.vibeSessionId || !state.turnId) return
    const completed = waitFor(state.process, "turn/completed", INTERRUPT_WAIT_MS)
    await state.process.rpc
      .request("turn/interrupt", { sessionId: state.vibeSessionId, expectedTurnId: state.turnId })
      .catch(() => undefined)
    await completed
    state.turnId = undefined
  }

  const step = async (request: Request, signal: AbortSignal) => {
    const state = await live(request.sessionID)
    if (state.timer) clearTimeout(state.timer)
    state.timer = undefined
    state.used = ++ticks

    const tail = analyze(request.prompt)
    const tools = request.tools.map(declare)
    const system = systemPrompt(request.prompt, request.tools)
    // Model and effort change on the running session (`config/model/write`), so they are not part of it. Neither is the
    // output limit: opencode shrinks it as the context fills, and restarting on every change would cost far more than
    // the limit saves. It applies from the next launch.
    const launch = fingerprint({ tools, system, key: request.apiKey, timeouts: request.timeouts })

    const continuing = state.held.size > 0 && covers(tail.results, state.held)

    // A changed tool list, prompt or setting means a new process, and the session resumes in it. Not while the held calls
    // are being answered: stopping then would throw away the Vibe turn and replace its session in the middle of a task.
    // The step that ends it (a `toolChoice: none` step offers no tools, for one) keeps the process, and the change applies
    // at the next step.
    if (state.process && state.launch !== launch && !continuing) {
      await releaseHeld(state, "superseded")
      await stopProcess(state)
    }

    // Held calls: answer them when opencode's history starts with exactly their results, otherwise supersede them
    if (state.held.size > 0 && !continuing) await releaseHeld(state, "superseded")

    const resumed = !state.process
    const process = state.process ?? (await launchProcess(request, tools, launch, state))
    const sessionId = state.vibeSessionId

    // Tool results with no held call to answer: the process died, opencode restarted or the held calls were released.
    // Vibe's call is gone for good, so the results go in a new Vibe session as part of the history. With no results
    // either (a restart's recovery, a retry after a failed step), the history alone goes in and the step continues it.
    const orphaned = !continuing && tail.user === undefined
    if (!continuing) {
      const behind = orphaned || state.compacted === true || state.userSeen !== tail.userCount - 1
      // A new process has no session attached yet, so it resumes the saved one even when nothing else changed
      if (!sessionId || behind || resumed) await beginSession(state, process, request, system, tail, resumed, orphaned)
      await applyModel(state, process, request)
      if (signal.aborted) throw new Error("Aborted")
    }

    const convert = ConvertVibeStream.make(request.tools, state.totals, state.watermark)
    const done = Promise.withResolvers<"tool-calls" | "turn">()
    const handle = (out: ConvertVibeStream.Output) => {
      if (out.compacted && !state.compacted) {
        // Saved at once: if opencode restarts before the Vibe turn ends, the divergence must not be forgotten
        state.compacted = true
        void save(request.sessionID, state)
      }
      out.parts.forEach(request.emit)
      if (out.finished) done.resolve(out.finished)
    }
    const unsubscribe = process.rpc.subscribe((notification) => {
      const owner = notification.params.sessionId
      if (typeof owner === "string" && owner !== state.vibeSessionId) return
      handle(convert.notification(notification.method, notification.params))
    })
    process.onCall((call) => {
      const out = convert.call(call)
      if (out.parts.some((part) => part.type === "tool-call")) {
        state.held.set(call.toolCallId, call)
        void call.closed.then(() => state.held.delete(call.toolCallId))
      }
      handle(out)
    })
    const stopped = process.exited.then(() => {
      throw new Error(`Vibe stopped unexpectedly. ${process.stderr().trim()}`.trim())
    })
    stopped.catch((error: unknown) => done.reject(error))
    const interrupt = () => {
      if (!state.vibeSessionId || !state.turnId) return
      void process.rpc
        .request("turn/interrupt", { sessionId: state.vibeSessionId, expectedTurnId: state.turnId })
        .catch(() => undefined)
    }
    signal.addEventListener("abort", interrupt, { once: true })

    const finished = await (async () => {
      if (continuing) {
        // The steer goes first: images a tool returned arrive here as a user message, and Vibe must hold it before the
        // results let it call the model again
        if (tail.user !== undefined && state.vibeSessionId && state.turnId) {
          await process.rpc.request("turn/steer", {
            sessionId: state.vibeSessionId,
            expectedTurnId: state.turnId,
            message: tail.blocks,
          })
          // A steer is user input Vibe has now seen, as a started one is
          state.userSeen = tail.userCount
          await save(request.sessionID, state)
        }
        const results = new Map(tail.results.map((result) => [result.toolCallId, result]))
        state.held.forEach((call, id) => {
          const result = results.get(id)
          state.held.delete(id)
          call.answer(result?.error ? { error: { message: fit(result.text) } } : { output: fit(result?.text ?? "") })
        })
      } else {
        const started = await process.rpc.request("turn/start", {
          sessionId: state.vibeSessionId,
          message: tail.user === undefined ? CONTINUE : tail.blocks,
        })
        state.turnId = String((started.turn as { id?: unknown } | undefined)?.id)
        // Vibe keeps the user message even when the turn is interrupted
        state.userSeen = tail.userCount
        await save(request.sessionID, state)
      }
      return done.promise
    })().finally(() => {
      unsubscribe()
      process.onCall(undefined)
      signal.removeEventListener("abort", interrupt)
    })

    state.totals = convert.totals()
    state.watermark = convert.watermark()
    await save(request.sessionID, state)
    if (finished === "turn") state.turnId = undefined
  }

  // A session without a process gets the warm one when it was started with the same tools, key and timeouts, else a
  // new one (socket, child, handshake). Either way `session/start` or `session/resume` follows.
  const launchProcess = async (request: Request, tools: VibeSocket.Tool[], launch: string, state: Live) => {
    const input: Launch = {
      tools,
      apiKey: request.apiKey,
      timeouts: request.timeouts,
      maxOutputTokens: request.maxOutputTokens,
    }
    // A step with no tools (the step limit) says nothing about what the next one offers
    if (tools.length > 0) latest = input
    const reused = await takeWarm(processKey(input))
    if (!reused) makeRoom()
    const process = reused ?? (await spawnProcess(input))
    state.process = process
    state.launch = launch
    void process.exited.then(() => {
      // A crash ends the process. The next message starts a new one and resumes.
      if (state.process !== process) return
      state.process = undefined
      state.launch = undefined
      state.turnId = undefined
      state.held.clear()
    })
    return process
  }

  // `session/resume` takes no model. The pick goes through `config/model/write`, session only so it never becomes the
  // user's own default.
  const applyModel = async (state: Live, process: VibeProcess.Interface, request: Request) => {
    if (state.model === request.model && state.effort === request.effort) return
    await process.rpc.request("config/model/write", {
      sessionId: state.vibeSessionId,
      modelAlias: request.model,
      ...(request.effort ? { reasoningEffort: request.effort } : {}),
      sessionOnly: true,
    })
    state.model = request.model
    state.effort = request.effort
  }

  const agentConfig = (system: string, process: VibeProcess.Interface) => ({
    cwd: deps.cwd,
    systemPrompt: system,
    approvalPolicy: "auto-approve",
    disabledTools: ["re:.*"],
    headless: true,
    trustWorkspace: false,
    // opencode shows no Vibe turn, and the plan is written for one that is watched. Older Vibe refuses the key.
    ...(VibeProbe.supported(VibeProbe.version(process), VibeProbe.TODO_PLAN_VERSION) ? { todoPlan: false } : {}),
  })

  // First message, a process restart, or a history Vibe has not seen: resume the saved Vibe session when it still
  // matches, otherwise start a new one with opencode's earlier history as one checkpoint.
  const beginSession = async (
    state: Live,
    process: VibeProcess.Interface,
    request: Request,
    system: string,
    tail: Tail,
    resumed: boolean,
    whole: boolean,
  ) => {
    const matches =
      !whole && !state.compacted && state.vibeSessionId !== undefined && state.userSeen === tail.userCount - 1
    if (matches && resumed) {
      await process.rpc.request("session/resume", {
        sessionId: state.vibeSessionId,
        agentConfig: agentConfig(system, process),
        interruptLeftTurn: true,
      })
      // The resumed session runs the model it was last given, which this process does not know
      state.model = undefined
      return
    }
    if (state.vibeSessionId) state.replaced.push(state.vibeSessionId)
    const started = await process.rpc.request("session/start", {
      agentConfig: agentConfig(system, process),
      model: request.model,
      ...(request.effort ? { reasoningEffort: request.effort } : {}),
      sessionOnly: true,
    })
    const session = (started.state as { session?: { id?: unknown } } | undefined)?.session
    state.vibeSessionId = String(session?.id)
    state.model = request.model
    state.effort = request.effort
    state.userSeen = 0
    state.compacted = false
    state.totals = ConvertVibeStream.EMPTY_TOTALS
    state.watermark = 0
    const earlier = checkpoint(request.prompt, tail, whole)
    if (earlier) {
      await process.rpc.request("session/context/inject", {
        sessionId: state.vibeSessionId,
        input: [{ type: "text", text: earlier }],
        asMessage: false,
      })
    }
    await save(request.sessionID, state)
  }

  const idle = async (sessionID: string) => {
    const state = lives.get(sessionID)
    if (!state) return
    await state.queue.catch(() => undefined)
    await releaseHeld(state, "interrupted")
    state.used = ++ticks
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      // Never while calls are held
      if (state.held.size === 0 && state.active === 0) void stopProcess(state)
    }, deps.idleMs ?? IDLE_MS)
    state.timer.unref()
  }

  // A title, summary or compaction. It must not share the chat's process: a second `session/start` on one connection
  // replaces the first session. It has no tools, so it never uses a chat's process, but it can use the warm one that an
  // earlier title or summary left (spec S34: a new `session/start` after `session/delete` takes 0.2 s).
  const utility = async (request: UtilityRequest, signal: AbortSignal) => {
    const input: Launch = { tools: [], apiKey: request.apiKey, timeouts: request.timeouts }
    const key = processKey(input)
    const reused = await takeWarm(key)
    if (!reused) makeRoom()
    const process = reused ?? (await spawnProcess(input))
    let sessionId: string | undefined
    let turnId: string | undefined
    let finished = false
    detached += 1
    try {
      const lastIndex = request.prompt.length - 1
      const last = request.prompt[lastIndex]
      const endsWithUser = last?.role === "user"
      const blocks = endsWithUser ? last.content.flatMap((part, index) => toBlock(part, index)) : CONTINUE
      const tail: Tail = { results: [], user: undefined, blocks, userCount: 1, start: lastIndex }
      const started = await process.rpc.request("session/start", {
        agentConfig: agentConfig(systemPrompt(request.prompt, []), process),
        model: request.model,
        sessionOnly: true,
      })
      sessionId = String((started.state as { session?: { id?: unknown } } | undefined)?.session?.id)
      const earlier = checkpoint(request.prompt, tail, !endsWithUser)
      if (earlier) {
        await process.rpc.request("session/context/inject", {
          sessionId,
          input: [{ type: "text", text: earlier }],
          asMessage: false,
        })
      }

      const convert = ConvertVibeStream.make([])
      const done = Promise.withResolvers<void>()
      const unsubscribe = process.rpc.subscribe((notification) => {
        if (notification.params.sessionId !== undefined && notification.params.sessionId !== sessionId) return
        const out = convert.notification(notification.method, notification.params)
        out.parts.forEach(request.emit)
        if (out.finished) done.resolve()
      })
      process.exited.then(() => done.reject(new Error(`Vibe stopped unexpectedly. ${process.stderr().trim()}`.trim())))
      const interrupt = () => {
        if (turnId)
          void process.rpc.request("turn/interrupt", { sessionId, expectedTurnId: turnId }).catch(() => undefined)
      }
      signal.addEventListener("abort", interrupt, { once: true })
      try {
        if (signal.aborted) throw new Error("Aborted")
        const turn = await process.rpc.request("turn/start", { sessionId, message: blocks })
        turnId = String((turn.turn as { id?: unknown } | undefined)?.id)
        await done.promise
        finished = true
      } finally {
        unsubscribe()
        signal.removeEventListener("abort", interrupt)
      }
    } finally {
      // Not `session/stop` first: the process stops answering after it
      const deleted = sessionId
        ? await process.rpc.request("session/delete", { sessionId }).then(
            () => true,
            () => false,
          )
        : false
      detached -= 1
      // A process that ended its turn and deleted its session is clean: the next title or summary starts on it
      const clean = finished && deleted
      if (clean) keepWarm(process, key)
      if (!clean) await process.stop()
    }
  }

  return {
    run: async (request, signal) => {
      const state = await live(request.sessionID)
      state.active += 1
      const next = state.queue
        .catch(() => undefined)
        .then(() => step(request, signal))
        .finally(() => {
          state.active -= 1
        })
      state.queue = next
      return next
    },
    idle,
    prewarm,
    utility,
    remove: async (sessionID) => {
      const state = lives.get(sessionID) ?? (await live(sessionID))
      await state.queue.catch(() => undefined)
      await releaseHeld(state, "session deleted")
      const doomed = [...state.replaced, ...(state.vibeSessionId ? [state.vibeSessionId] : [])]
      if (doomed.length > 0) {
        // After a restart no process is live, so a short-lived one with the same home deletes the saved sessions
        const executable = deps.executable()
        const process =
          state.process ??
          (executable
            ? await VibeProcess.start({
                executable,
                env: await deps.env({}),
                cwd: deps.cwd,
                tools: [],
                clientVersion: deps.clientVersion,
                spawn: deps.spawn,
              }).catch(() => undefined)
            : undefined)
        // Not `session/stop` first: the process stops answering after it
        await process?.rpc.request("storage/sessions/delete", { sessionIds: doomed }).catch(() => undefined)
        if (process && process !== state.process) await process.stop()
      }
      await stopProcess(state)
      lives.delete(sessionID)
      await deps.store.remove(sessionID)
    },
    close: async () => {
      await warming
      await Promise.all([...warm].map(dropWarm))
      await Promise.all(
        [...lives.values()].map(async (state) =>
          releaseHeld(state, "opencode is closing").then(() => stopProcess(state)),
        ),
      )
      lives.clear()
    },
  }
}

/** opencode's system text, plus what the model must know about Vibe's own tools, which cannot be hidden. */
function systemPrompt(prompt: LanguageModelV3Prompt, tools: readonly LanguageModelV3FunctionTool[]) {
  const system = prompt.flatMap((message) => (message.role === "system" ? [message.content] : [])).join("\n\n")
  const names = tools.map((tool) => `opencode.${VibeToolNames.exposed(tool.name)}`)
  const note =
    "Only tools named opencode.* work in this environment" +
    (names.length > 0 ? ` (${names.join(", ")})` : "") +
    ". The tools bash, read_file, write_file, edit, run_typescript, skill and search_tool_functions are disabled and always fail; never call them."
  // A blank prompt is rejected by Vibe
  return (system ? system + "\n\n" : "") + note
}

/** A user message block as `turn/start` takes it. Images go inline (base64): a `file` source must lie in the workspace. */
type Block =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image"
      readonly attachment: {
        readonly source: { readonly kind: "inline"; readonly data: string }
        readonly alias: string
        readonly mimeType: string
      }
    }

interface Tail {
  readonly results: readonly { toolCallId: string; text: string; error: boolean }[]
  readonly user: string | undefined
  /** The same user input as `user`, with images, for `turn/start` and `turn/steer`. */
  readonly blocks: readonly Block[]
  readonly userCount: number
  /** Index in the prompt of the first message of the newest unanswered input. */
  readonly start: number
}

// What opencode's history holds that Vibe has not answered yet: tool results, then new user text
function analyze(prompt: LanguageModelV3Prompt): Tail {
  const lastAssistant = prompt.findLastIndex((message) => message.role === "assistant")
  const after = prompt.slice(lastAssistant + 1)
  const results = after.flatMap((message) =>
    message.role === "tool"
      ? message.content.flatMap((part) =>
          part.type === "tool-result" ? [{ toolCallId: part.toolCallId, ...render(part.output) }] : [],
        )
      : [],
  )
  const userMessages = after.flatMap((message) => (message.role === "user" ? [message] : []))
  const users = userMessages.map((message) =>
    message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
  )
  const blocks = userMessages.flatMap((message) => message.content.flatMap((part, index) => toBlock(part, index)))
  const userCount = prompt.filter((message) => message.role === "user").length
  const firstNew = after.findIndex((message) => message.role === "user" || message.role === "tool")
  return {
    results,
    user: userMessages.length > 0 ? users.join("\n\n") : undefined,
    blocks,
    userCount,
    start: firstNew === -1 ? prompt.length : lastAssistant + 1 + firstNew,
  }
}

function toBlock(part: LanguageModelV3TextPart | LanguageModelV3FilePart, index: number): Block[] {
  if (part.type === "text") return [{ type: "text", text: part.text }]
  if (!part.mediaType.startsWith("image/"))
    return [{ type: "text", text: `[${part.mediaType} file omitted: Mistral Vibe takes images and text only]` }]
  const data = base64(part.data)
  if (!data) return [{ type: "text", text: "[image omitted: it has no data opencode can send to Mistral Vibe]" }]
  return [
    {
      type: "image",
      attachment: {
        source: { kind: "inline", data },
        alias: part.filename ?? `image-${index + 1}`,
        mimeType: part.mediaType,
      },
    },
  ]
}

function base64(data: string | Uint8Array | URL) {
  if (data instanceof Uint8Array) return Buffer.from(data).toString("base64")
  if (typeof data === "string") return data.startsWith("data:") ? data.slice(data.indexOf(",") + 1) : data
  // A remote URL is not fetched here
  return data.protocol === "data:" ? data.href.slice(data.href.indexOf(",") + 1) : undefined
}

function render(output: LanguageModelV3ToolResultOutput): { text: string; error: boolean } {
  if (output.type === "text") return { text: output.value, error: false }
  if (output.type === "error-text") return { text: output.value, error: true }
  if (output.type === "json") return { text: JSON.stringify(output.value), error: false }
  if (output.type === "error-json") return { text: JSON.stringify(output.value), error: true }
  if (output.type === "execution-denied")
    return { text: output.reason ?? "The user denied this tool call", error: true }
  // Vibe's socket takes JSON, not images: an image sent as data arrives as base64 text (tens of thousands of tokens)
  // that the model then decodes with run_typescript. So say what was left out instead.
  return {
    text: output.value
      .map((part) =>
        part.type === "text"
          ? part.text
          : `[${part.type} omitted: Mistral Vibe cannot take files or images in tool results]`,
      )
      .join("\n"),
    error: false,
  }
}

export function fit(text: string) {
  if (text.length <= MAX_RESULT_CHARS) return text
  const omitted = text.length - KEEP_HEAD - KEEP_TAIL
  return [
    text.slice(0, KEEP_HEAD),
    `[opencode: this result has ${text.length} characters and only ${KEEP_HEAD + KEEP_TAIL} are shown, so ${omitted} characters in the middle are omitted. The rest cannot be read from a file here. To see it, call the tool again with a narrower request: a line range, a search pattern, or a command that prints less.]`,
    text.slice(text.length - KEEP_TAIL),
  ].join("\n")
}

function covers(results: Tail["results"], held: ReadonlyMap<string, unknown>) {
  const ids = new Set(results.map((result) => result.toolCallId))
  return held.size > 0 && [...held.keys()].every((id) => ids.has(id))
}

// The earlier conversation as one factual block. A command-like wording ("acknowledge nothing") was refused by Mistral
// as a prompt injection, so this only states what happened.
function checkpoint(prompt: LanguageModelV3Prompt, tail: Tail, whole = false) {
  const lastUser = prompt.findLastIndex((message) => message.role === "user")
  const earlier = prompt
    .slice(0, whole ? prompt.length : lastUser === -1 ? tail.start : lastUser)
    .filter((message) => message.role !== "system")
  if (earlier.length === 0) return undefined
  const lines = earlier.flatMap((message) => {
    if (message.role === "user")
      return [
        `The user said: ${message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")}`,
      ]
    if (message.role === "assistant")
      return message.content.flatMap((part) => {
        if (part.type === "text") return [`The assistant replied: ${part.text}`]
        if (part.type === "tool-call")
          return [`The assistant called ${part.toolName} with ${JSON.stringify(part.input)}`]
        return []
      })
    if (message.role === "tool")
      return message.content.flatMap((part) =>
        part.type === "tool-result" ? [`The tool ${part.toolName} returned: ${fit(render(part.output).text)}`] : [],
      )
    return []
  })
  return `<conversation-checkpoint>\nEarlier in this conversation:\n${lines.join("\n")}\n</conversation-checkpoint>`
}

function declare(tool: LanguageModelV3FunctionTool): VibeSocket.Tool {
  return {
    namespace: "opencode",
    name: VibeToolNames.exposed(tool.name),
    description: tool.description ?? "",
    inputSchema: tool.inputSchema as Record<string, unknown>,
    outputSchema: null,
    modelAccess: "direct",
  }
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function waitFor(process: VibeProcess.Interface, method: string, timeoutMs: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      unsubscribe()
      resolve()
    }, timeoutMs)
    timer.unref()
    const unsubscribe = process.rpc.subscribe((notification) => {
      if (notification.method !== method) return
      clearTimeout(timer)
      unsubscribe()
      resolve()
    })
  })
}
