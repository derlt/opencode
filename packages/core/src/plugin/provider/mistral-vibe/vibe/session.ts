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
import { VibeRpc } from "./rpc.js"
import type { VibeSocket } from "./socket.js"

/**
 * How long the last idle process of its kind is kept. A process costs about 200 MB and 5 seconds of CPU to start, while
 * an idle one can take over any session with the same tools and key in 0.3 s, so one per kind is worth keeping.
 */
export const IDLE_MS = 30 * 60_000
/** Any other idle process stops sooner: those left by parallel subagents, started ahead of a step or by a title. */
export const WARM_MS = 3 * 60_000
/**
 * Live Vibe processes, idle ones included, over all Locations. The least recently used idle one stops to make room. A
 * busy one never does.
 */
export const MAX_PROCESSES = 6
/** Warm processes kept at once: one for chat steps and one for titles and summaries. */
const MAX_WARM = 2

/**
 * Vibe saves a tool result of about 16,000 characters or more to a file and shows the model a 9,000-character excerpt
 * with instructions to read the file with `read_file` or `jq`, which are denied here. The model then loops: it tried
 * the denied tools and called the opencode tool again, sometimes four times at once, for 43 model calls. The
 * limit is fixed in Vibe. So opencode cuts a long result itself, below the limit, with guidance that works here.
 * Vibe counts the result as JSON, where a line break or a quote is two characters and a color code six.
 */
export const MAX_RESULT_JSON_CHARS = 15_000
const KEEP_HEAD = 8_000
const KEEP_TAIL = 3_000
/** What the head and tail may take as JSON. The note between them needs the rest. */
const KEEP_HEAD_JSON = 10_000
const KEEP_TAIL_JSON = 4_000
/**
 * A Vibe session holds the whole conversation on disk, on top of opencode's own copy. Its use is the prompt cache, long
 * gone after this time, so it is deleted and a later message starts a new one from opencode's history.
 */
const EXPIRE_MS = 30 * 24 * 60 * 60_000
const SWEEP_EVERY_MS = 24 * 60 * 60_000
/** A step this soon after the last one should find that one's prompt in the cache. */
const CACHE_EXPECTED_MS = 5 * 60_000
/** Smaller prompts lose too little to warn about. */
const CACHE_WORTH_TOKENS = 20_000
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
  /**
   * The start of the history Vibe has seen, as a hash. opencode's compaction replaces it, and the number of user
   * messages alone can come out the same.
   */
  readonly anchor?: string
  /** The tool calls of Vibe's last reply, so results that never reached it are known to belong there. */
  readonly calls?: readonly string[]
  /** Vibe sessions replaced by a resync, deleted when the opencode session goes idle or is deleted. */
  readonly replaced: readonly string[]
  /** Vibe's running totals carry on after `session/resume`, so a step's usage needs the totals at its start. */
  readonly totals?: ConvertVibeStream.Totals
  /** Vibe compacted its own history, so its session no longer matches opencode's and must not be continued. */
  readonly compacted?: boolean
  /** When it was last saved, in milliseconds. */
  readonly used?: number
}

export interface Store {
  readonly get: (sessionID: string) => Promise<Saved | undefined>
  readonly set: (sessionID: string, saved: Saved) => Promise<void>
  readonly remove: (sessionID: string) => Promise<void>
  /** Every saved session, for the cleanup. */
  readonly list?: () => Promise<readonly { readonly sessionID: string; readonly saved: Saved }[]>
}

/** What costs time or tokens and shows nowhere else. Never carries keys, prompts or results. */
export type Log = (level: "info" | "warning", message: string, details: Record<string, string | number>) => void

/** A title, summary or compaction: standalone, with no tools, never part of the chat's Vibe session. */
export interface UtilityRequest {
  readonly model: string
  readonly effort?: string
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
  /** Passed to every manager of the same server, so they share processes and one limit. */
  readonly shared?: Shared
  readonly log?: Log
}

/** The processes of all managers in one server: each Location has its own manager, but memory is one. */
export interface Shared {
  readonly members: Set<Member>
  /** Counts process uses, so the pool stops the oldest idle one. */
  ticks: number
  /** When stored Vibe sessions were last cleaned up. */
  swept?: number
}

export const shared = (): Shared => ({ members: new Set(), ticks: 0 })

interface Member {
  readonly count: () => number
  readonly knows: (sessionID: string) => boolean
  readonly spares: () => Spare[]
}

/** A running process nobody needs now: a warm one, or that of a session between messages, which can resume in another. */
interface Spare {
  readonly process: VibeProcess.Interface
  readonly key: string
  readonly maxOutputTokens?: number
  /** Warm processes have no last use, so they go first. */
  readonly used: number
  /** The owner forgets the process, which now belongs to the caller. */
  readonly release: () => void
  readonly stop: () => Promise<void>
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
  offExit: () => void
}

export interface Interface {
  readonly run: (request: Request, signal: AbortSignal) => Promise<void>
  /** Runs the request in a throwaway Vibe session in its own process, then deletes the session. */
  readonly utility: (request: UtilityRequest, signal: AbortSignal) => Promise<void>
  /**
   * Starts a process ahead of the session's next step, with the settings of the latest step, so the step skips the 4
   * seconds of starting it. Does nothing before a first step, when the session has a process, when an idle one can
   * serve it, or when the pool is full: a guess never stops a session's process.
   */
  readonly prewarm: (sessionID: string) => Promise<void>
  /** opencode stopped running the session: answer held calls, interrupt, start the idle timer. */
  readonly idle: (sessionID: string) => Promise<void>
  /** The session left this Location or was archived: stop its process, so another Location can open its Vibe session. */
  readonly release: (sessionID: string) => Promise<void>
  /** The opencode session was deleted. */
  readonly remove: (sessionID: string) => Promise<void>
  readonly close: () => Promise<void>
}

interface Live {
  process?: VibeProcess.Interface
  /** The process being stopped. It holds the Vibe session until it is gone, so a resume waits for it. */
  stopping?: Promise<void>
  /** Fingerprint of the settings fixed at process start (tools, key, timeouts). */
  key?: string
  /** The output limit the process was started with. */
  maxOutputTokens?: number
  offExit?: () => void
  /** The system prompt the attached Vibe session was opened with. */
  system?: string
  vibeSessionId?: string
  /** The model and effort the Vibe session runs with now. */
  model?: string
  effort?: string
  turnId?: string
  userSeen: number
  anchor?: string
  calls: readonly string[]
  /** Whether this process got the results of `calls`. Not saved: after a crash Vibe may not have kept them. */
  answered: boolean
  /** Vibe compacted its own history during this Vibe turn, so it no longer matches opencode's. */
  compacted?: boolean
  replaced: string[]
  held: Map<string, VibeSocket.Call>
  /** Steps queued or running, so the idle timer never stops a process that is in use. */
  active: number
  /** Steps ever asked for, so an event about an earlier one does not touch a later one. */
  runs: number
  totals: ConvertVibeStream.Totals
  watermark: number
  timer?: ReturnType<typeof setTimeout>
  /** The last model call, whose prompt the next one should find in the cache. */
  last?: { readonly at: number; readonly model: string; readonly input: number }
  /** When the session last used its process, as a tick of `Shared`. */
  used: number
  // One step at a time per opencode session
  queue: Promise<unknown>
}

export function make(deps: Dependencies): Interface {
  const lives = new Map<string, Live>()
  const maxProcesses = deps.maxProcesses ?? MAX_PROCESSES
  const pool = deps.shared ?? shared()
  const warmMs = deps.warmMs ?? WARM_MS
  const idleMs = deps.idleMs ?? IDLE_MS
  let closed = false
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
      anchor: saved?.anchor,
      calls: saved?.calls ?? [],
      answered: false,
      compacted: saved?.compacted,
      replaced: [...(saved?.replaced ?? [])],
      held: new Map(),
      active: 0,
      runs: 0,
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
          anchor: state.anchor,
          calls: state.calls,
          replaced: state.replaced,
          totals: state.totals,
          compacted: state.compacted,
          used: Date.now(),
        })
      : Promise.resolve()

  // The session no longer has a process. What it takes to resume (`vibeSessionId`, `userSeen`) stays.
  const detach = (state: Live) => {
    state.offExit?.()
    state.offExit = undefined
    state.process = undefined
    state.key = undefined
    state.maxOutputTokens = undefined
    state.system = undefined
    state.turnId = undefined
    state.model = undefined
    state.effort = undefined
    if (state.timer) clearTimeout(state.timer)
    state.timer = undefined
  }

  const stopProcess = async (state: Live) => {
    const current = state.process
    detach(state)
    if (!current) return
    const stopping = current.stop().catch(() => undefined)
    state.stopping = stopping
    await stopping
    if (state.stopping === stopping) state.stopping = undefined
  }

  // Between messages: no step queued or running, no call held, no Vibe turn left open
  const isIdle = (state: Live) => state.active === 0 && state.held.size === 0 && state.turnId === undefined

  const member: Member = {
    count: () => [...lives.values()].filter((state) => state.process).length + warm.length + starting + detached,
    knows: (sessionID) => lives.has(sessionID),
    spares: () => [
      ...warm.map((item) => ({
        process: item.process,
        key: item.key,
        used: 0,
        release: () => forgetWarm(item),
        stop: () => dropWarm(item),
      })),
      ...[...lives.values()].flatMap((state) =>
        state.process && state.key && isIdle(state)
          ? [
              {
                process: state.process,
                key: state.key,
                maxOutputTokens: state.maxOutputTokens,
                used: state.used,
                release: () => detach(state),
                stop: () => stopProcess(state),
              },
            ]
          : [],
      ),
    ],
  }
  pool.members.add(member)

  const liveProcesses = () => [...pool.members].reduce((total, item) => total + item.count(), 0)
  const spares = () => [...pool.members].flatMap((item) => item.spares()).sort((a, b) => a.used - b.used)

  const forgetWarm = (current: Warm) => {
    current.offExit()
    clearTimeout(current.timer)
    warm = warm.filter((item) => item !== current)
  }

  const dropWarm = (current: Warm) => {
    forgetWarm(current)
    return current.process.stop().catch(() => undefined)
  }

  // A newer process of the same kind replaces the older one
  const keepWarm = (process: VibeProcess.Interface, key: string) => {
    if (closed) return void process.stop().catch(() => undefined)
    warm.filter((item) => item.key === key).forEach((item) => void dropWarm(item))
    while (warm.length >= MAX_WARM) void dropWarm(warm[0]!)
    const timer = setTimeout(() => void dropWarm(entry), warmMs)
    timer.unref()
    const entry: Warm = { process, key, timer, offExit: () => {} }
    warm.push(entry)
    entry.offExit = process.onExit(() => forgetWarm(entry))
  }

  // An idle process started with what the caller needs, whichever session or Location had it: opening another Vibe
  // session in it takes 0.3 s and no memory, where a new process takes 5 s and 200 MB. The session that loses it
  // resumes the same way at its next step.
  const takeSpare = async (key: string, maxOutputTokens?: number) => {
    if (warmingKey === key) await warming
    const spare = spares().find((item) => item.key === key && roomy(item.maxOutputTokens, maxOutputTokens))
    spare?.release()
    return spare
  }

  // Stops idle processes, least recently used first, until there is room for one more. A session with a step queued,
  // running or holding calls keeps its process even when that leaves the pool over its limit. The stopped session
  // resumes in another process at its next step.
  const makeRoom = () => {
    while (liveProcesses() >= maxProcesses) {
      const oldest = spares()[0]
      if (!oldest) return
      void oldest.stop()
    }
  }

  const spawnProcess = async (launch: Launch) => {
    starting += 1
    try {
      const executable = deps.executable()
      if (!executable) throw new Error("Vibe is not installed. Install it with `uv tool install mistral-vibe`.")
      const began = Date.now()
      const process = await VibeProcess.start({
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
      if (!closed) {
        deps.log?.("info", "Mistral Vibe process started", {
          pid: process.pid ?? 0,
          ms: Date.now() - began,
          tools: launch.tools.length,
          // `starting` still counts this one
          running: liveProcesses(),
        })
        return process
      }
      await process.stop()
      throw new Error("opencode is closing")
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
    if (closed || warming || spares().some((item) => item.key === key && roomy(item.maxOutputTokens, undefined))) return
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
    const process = state.process
    const ended = Promise.withResolvers<boolean>()
    const unsubscribe = process.rpc.subscribe((notification) => {
      if (notification.method === "turn/completed" && notification.params.sessionId === state.vibeSessionId)
        ended.resolve(true)
    })
    const offExit = process.onExit(() => ended.resolve(true))
    const timer = setTimeout(() => ended.resolve(false), INTERRUPT_WAIT_MS)
    // Refused when the Vibe turn ended by itself meanwhile, so there is nothing to wait for
    process.rpc
      .request("turn/interrupt", { sessionId: state.vibeSessionId, expectedTurnId: state.turnId })
      .catch(() => ended.resolve(true))
    const settled = await ended.promise
    clearTimeout(timer)
    unsubscribe()
    offExit()
    state.turnId = undefined
    // A Vibe turn that cannot be interrupted would refuse the next one
    if (!settled) await stopProcess(state)
  }

  const step = async (request: Request, signal: AbortSignal) => {
    if (signal.aborted) throw new Error("Aborted")
    const state = await live(request.sessionID)
    if (state.timer) clearTimeout(state.timer)
    state.timer = undefined
    state.used = ++pool.ticks

    const tail = analyze(request.prompt)
    const tools = declareAll(request.tools)
    const system = systemPrompt(request.prompt, tools)
    const input: Launch = {
      tools,
      apiKey: request.apiKey,
      timeouts: request.timeouts,
      maxOutputTokens: request.maxOutputTokens,
    }
    const key = processKey(input)

    // Held calls: answer them when opencode's history starts with exactly their results, otherwise supersede them
    const continuing = state.held.size > 0 && covers(tail.results, state.held)
    if (state.held.size > 0 && !continuing) await releaseHeld(state, "superseded")

    // Changed tools, key or timeouts mean another process, and the session resumes in it. Not while the held calls are
    // being answered: stopping then would throw away the Vibe turn and replace its session in the middle of a task. The
    // step that ends it (a `toolChoice: none` step offers no tools, for one) keeps the process, and the change applies
    // at the next step. A changed model, effort or system prompt applies in the same process.
    // The output limit is not in the key: opencode shrinks it as the context fills, and restarting on every change would
    // cost far more than the limit saves. But once opencode compacts, a process started near the end of the window must
    // not cut every later answer short.
    if (state.process && !continuing && (state.key !== key || !roomy(state.maxOutputTokens, request.maxOutputTokens)))
      await stopProcess(state)

    const resumed = !state.process
    const process = state.process ?? (await launchProcess(input, key, state))
    if (signal.aborted) throw new Error("Aborted")

    // With nothing to continue in the saved Vibe session and no new message (a retry after a failed step), the whole
    // history goes in a new one and the step continues it.
    const orphaned = !continuing && tail.users.length === 0
    const blocks = continuing
      ? tail.users.flatMap((message) => message.blocks)
      : await openSession(state, process, request, system, tail, {
          unseen: state.compacted ? "Vibe compacted its session" : unseenInput(state, tail),
          resumed,
          orphaned,
        })
    if (!continuing) await applyModel(state, process, request)
    if (signal.aborted) throw new Error("Aborted")

    const convert = ConvertVibeStream.make(request.tools, state.totals, state.watermark)
    const done = Promise.withResolvers<ConvertVibeStream.Finished>()
    // Rejected when the process dies, which can be before anything waits for it
    done.promise.catch(() => undefined)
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
    // Not `state.held`, which loses a call as soon as Vibe closes it
    const called = new Set<string>()
    process.onCall((call) => {
      const out = convert.call(call)
      if (out.parts.some((part) => part.type === "tool-call")) {
        called.add(call.toolCallId)
        state.held.set(call.toolCallId, call)
        void call.closed.then(() => state.held.delete(call.toolCallId))
      }
      handle(out)
    })
    const offExit = process.onExit(() => done.reject(stoppedError(process)))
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
        if (blocks.length > 0 && state.vibeSessionId && state.turnId) {
          await process.rpc.request("turn/steer", {
            sessionId: state.vibeSessionId,
            expectedTurnId: state.turnId,
            message: blocks,
          })
          // A steer is user input Vibe has now seen, as a started one is
          state.userSeen = tail.userCount
          state.anchor = tail.anchor
          await save(request.sessionID, state)
        }
        // Vibe calls the model again as soon as it has the results
        if (signal.aborted) throw new Error("Aborted")
        const results = new Map(tail.results.map((result) => [result.toolCallId, result]))
        state.answered = true
        state.held.forEach((call, id) => {
          const result = results.get(id)
          state.held.delete(id)
          call.answer(result?.error ? { error: { message: fit(result.text) } } : { output: fit(result?.text ?? "") })
        })
      } else {
        const started = await process.rpc.request("turn/start", {
          sessionId: state.vibeSessionId,
          message: blocks.length === 0 ? CONTINUE : blocks,
        })
        state.turnId = String((started.turn as { id?: unknown } | undefined)?.id)
        // Vibe keeps the user message even when the turn is interrupted
        state.userSeen = tail.userCount
        state.anchor = tail.anchor
        // An abort while Vibe was starting the turn had no turn to interrupt yet
        if (signal.aborted) interrupt()
        await save(request.sessionID, state)
      }
      return done.promise
    })().finally(() => {
      unsubscribe()
      offExit()
      process.onCall(undefined)
      signal.removeEventListener("abort", interrupt)
    })

    checkCache(request, state, convert.totals())
    state.totals = convert.totals()
    state.watermark = convert.watermark()
    if (finished === "tool-calls") {
      state.calls = [...called]
      state.answered = false
    }
    await save(request.sessionID, state)
    if (finished === "turn") state.turnId = undefined
    if (finished === "bypassed") await stopProcess(state)
  }

  // A lost prompt cache shows only as a slow and expensive step, so say it
  const checkCache = (request: Request, state: Live, totals: ConvertVibeStream.Totals) => {
    // An interrupted step reports no usage, and several calls in one step cannot be told apart
    if (totals.modelCalls - state.totals.modelCalls !== 1) return
    const usage = ConvertVibeStream.usage(state.totals, totals).inputTokens
    const input = usage.total ?? 0
    const cached = usage.cacheRead ?? 0
    const last = state.last
    state.last = { at: Date.now(), model: request.model, input }
    if (!last || last.model !== request.model || last.input < CACHE_WORTH_TOKENS) return
    if (Date.now() - last.at > CACHE_EXPECTED_MS || cached >= last.input / 2) return
    deps.log?.("warning", "Mistral Vibe step missed the prompt cache", {
      sessionID: request.sessionID,
      model: request.model,
      input,
      cached,
      previous: last.input,
      secondsSince: Math.round((Date.now() - last.at) / 1000),
    })
  }

  // A session without a process gets an idle one that was started with the same tools, key and timeouts, else a new one
  // (socket, child, handshake). Either way `session/start` or `session/resume` follows.
  const launchProcess = async (input: Launch, key: string, state: Live) => {
    // A step with no tools (the step limit) says nothing about what the next one offers
    if (input.tools.length > 0) latest = input
    await state.stopping
    const reused = await takeSpare(key, input.maxOutputTokens)
    if (!reused) makeRoom()
    const process = reused?.process ?? (await spawnProcess(input))
    state.process = process
    state.key = key
    state.maxOutputTokens = reused ? reused.maxOutputTokens : input.maxOutputTokens
    state.offExit = process.onExit(() => {
      // A crash ends the process. The next message starts a new one and resumes.
      if (state.process !== process) return
      state.held.clear()
      state.answered = false
      detach(state)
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

  // opencode's sessions are not Vibe projects: Vibe 3.2.10 stamps the local project of the folder holding the cwd when
  // `project` is absent, filing the session under the user's checkout in Vibe's own project store and applying that
  // project's settings to it. `none` keeps it unstamped, as it was before that release.
  const noProject = { kind: "none" } as const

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

  // Gets the process onto a Vibe session that matches opencode's history, and returns the user input it still lacks.
  // First message, another process, a new system prompt, or a history Vibe has not seen: resume the saved Vibe session
  // when it still matches, otherwise start a new one with opencode's earlier history as one checkpoint.
  const openSession = async (
    state: Live,
    process: VibeProcess.Interface,
    request: Request,
    system: string,
    tail: Tail,
    // `unseen` as text says why the saved Vibe session cannot go on
    options: { readonly unseen: readonly Block[] | string; readonly resumed: boolean; readonly orphaned: boolean },
  ): Promise<readonly Block[]> => {
    const unseen = options.unseen
    const matches = typeof unseen !== "string" && state.vibeSessionId !== undefined
    if (matches && !options.resumed && state.system === system) return unseen
    state.system = undefined
    if (matches) {
      // Vibe ignores the `agentConfig` of a resume for the session that is already open, so the new system prompt would
      // never apply. Opening another one first closes it; an ephemeral one leaves nothing on disk.
      if (!options.resumed)
        await process.rpc.request("session/start", {
          agentConfig: agentConfig(system, process),
          kind: "ephemeral",
          project: noProject,
          sessionOnly: true,
          historyLimit: 1,
        })
      const opened = await process.rpc
        .request("session/resume", {
          sessionId: state.vibeSessionId,
          agentConfig: agentConfig(system, process),
          interruptLeftTurn: true,
          // The answer carries this many entries of the history, which opencode has
          historyLimit: 1,
        })
        .then(
          (result) => {
            // Its events carry on from here, whatever this process or an earlier one counted
            if (typeof result.lastEventId === "number") state.watermark = result.lastEventId
            return true
          },
          (error: unknown) => {
            // Its files are gone, or another process still holds it. opencode's own history can always replace it.
            if (error instanceof VibeRpc.Error && (error.code === "not_found" || error.code === "conflict"))
              return false
            throw error
          },
        )
      if (opened) {
        // The resumed session runs the model it was last given, which this process does not know
        state.model = undefined
        state.system = system
        return unseen
      }
    }
    if (state.vibeSessionId) {
      state.replaced.push(state.vibeSessionId)
      deps.log?.("info", "Mistral Vibe session rebuilt from history", {
        sessionID: request.sessionID,
        reason: typeof unseen === "string" ? unseen : "Vibe no longer has the session, or another process holds it",
      })
    }
    const started = await process.rpc.request("session/start", {
      agentConfig: agentConfig(system, process),
      model: request.model,
      ...(request.effort ? { reasoningEffort: request.effort } : {}),
      project: noProject,
      sessionOnly: true,
      historyLimit: 1,
    })
    const session = (started.state as { session?: { id?: unknown } } | undefined)?.session
    state.vibeSessionId = String(session?.id)
    state.model = request.model
    state.effort = request.effort
    state.system = system
    state.userSeen = 0
    state.anchor = undefined
    state.calls = []
    state.answered = false
    state.compacted = false
    state.last = undefined
    state.totals = ConvertVibeStream.EMPTY_TOTALS
    state.watermark = 0
    const earlier = checkpoint(request.prompt, options.orphaned ? request.prompt.length : tail.start)
    if (earlier) {
      await process.rpc.request("session/context/inject", {
        sessionId: state.vibeSessionId,
        input: [{ type: "text", text: earlier }],
        asMessage: false,
      })
    }
    await save(request.sessionID, state)
    return tail.users.flatMap((message) => message.blocks)
  }

  // Runs when the steps asked for so far are done, and not at all when another was asked for meanwhile: the event that
  // led here is then about an earlier one, and the later one's held calls are not to be touched. A step asked for while
  // it runs waits for it.
  const afterSteps = (state: Live, task: () => Promise<void>) => {
    const runs = state.runs
    const next = state.queue
      .catch(() => undefined)
      .then(() => (state.runs === runs ? task() : undefined))
      .catch(() => undefined)
    state.queue = next
    return next
  }

  // Stops the idle session's process after a short time when another idle one can take over, else after a long one
  const armTimer = (sessionID: string, state: Live) => {
    if (state.timer) clearTimeout(state.timer)
    const stop = () => {
      if (isIdle(state)) void stopProcess(state)
    }
    const short = Math.min(warmMs, idleMs)
    state.timer = setTimeout(() => {
      if (spares().filter((item) => item.key === state.key).length > 1) return stop()
      state.timer = setTimeout(stop, idleMs - short)
      state.timer.unref()
    }, short)
    state.timer.unref()
  }

  // A resync left these behind and nothing opens them again. Each holds the whole conversation on disk.
  const pruneReplaced = async (sessionID: string, state: Live) => {
    if (state.replaced.length === 0 || !state.process) return
    const gone = await deleteStored(state.process, state.replaced)
    state.replaced = state.replaced.filter((id) => !gone.has(id))
    if (gone.size > 0) await save(sessionID, state)
  }

  // Once a day, the leftovers of sessions nobody has opened since opencode started: Vibe sessions that a resync
  // replaced and no idle process was there to delete, and those unused for a long time.
  const sweep = async (process: VibeProcess.Interface) => {
    const now = Date.now()
    if (!deps.store.list || (pool.swept !== undefined && now - pool.swept < SWEEP_EVERY_MS)) return
    pool.swept = now
    const open = (sessionID: string) => [...pool.members].some((item) => item.knows(sessionID))
    const stored = (await deps.store.list()).filter((item) => !open(item.sessionID))
    // Saved by an earlier version, without a time: it counts from now
    for (const item of stored)
      if (item.saved.used === undefined && !open(item.sessionID))
        await deps.store.set(item.sessionID, { ...item.saved, used: now })
    const expired = (saved: Saved) => saved.used !== undefined && now - saved.used > EXPIRE_MS
    const ids = stored.flatMap((item) => [
      ...item.saved.replaced,
      ...(expired(item.saved) ? [item.saved.vibeSessionId] : []),
    ])
    if (ids.length === 0) return
    const gone = await deleteStored(process, ids)
    for (const item of stored) {
      // It may have been opened meanwhile, and then what was read is old
      if (open(item.sessionID)) continue
      const replaced = item.saved.replaced.filter((id) => !gone.has(id))
      if (gone.has(item.saved.vibeSessionId) && replaced.length === 0) await deps.store.remove(item.sessionID)
      else if (replaced.length < item.saved.replaced.length)
        await deps.store.set(item.sessionID, { ...item.saved, used: item.saved.used ?? now, replaced })
    }
    deps.log?.("info", "Mistral Vibe deleted old stored sessions", { deleted: gone.size, asked: ids.length })
  }

  const idle = async (sessionID: string) => {
    const state = lives.get(sessionID)
    if (!state) return
    await afterSteps(state, async () => {
      await releaseHeld(state, "interrupted")
      state.used = ++pool.ticks
      await pruneReplaced(sessionID, state).catch(() => undefined)
      if (!state.process) return
      armTimer(sessionID, state)
      // Not awaited: the session's next step must not wait for it
      void sweep(state.process).catch(() => undefined)
    })
  }

  const release = async (sessionID: string) => {
    const state = lives.get(sessionID)
    if (!state) return
    const runs = state.runs
    await afterSteps(state, async () => {
      await releaseHeld(state, "the session was moved or archived")
      await stopProcess(state)
      // Read again from the store when it comes back: another Location may have used it meanwhile
      if (state.runs === runs) lives.delete(sessionID)
    })
  }

  // A title, summary or compaction. It must not share the chat's process: a second `session/start` on one connection
  // replaces the first session. It has no tools, so it never uses a chat's process, but it can use the warm one that an
  // earlier title or summary left (a new `session/start` after `session/delete` takes 0.2 s).
  const utility = async (request: UtilityRequest, signal: AbortSignal) => {
    const input: Launch = { tools: [], apiKey: request.apiKey, timeouts: request.timeouts }
    const key = processKey(input)
    if (signal.aborted) throw new Error("Aborted")
    const reused = await takeSpare(key)
    if (!reused) makeRoom()
    const process = reused?.process ?? (await spawnProcess(input))
    let sessionId: string | undefined
    let turnId: string | undefined
    let finished = false
    detached += 1
    try {
      const lastIndex = request.prompt.length - 1
      const last = request.prompt[lastIndex]
      const endsWithUser = last?.role === "user"
      const blocks = endsWithUser ? last.content.flatMap((part, index) => toBlock(part, index)) : CONTINUE
      const started = await process.rpc.request("session/start", {
        agentConfig: agentConfig(systemPrompt(request.prompt, []), process),
        model: request.model,
        ...(request.effort ? { reasoningEffort: request.effort } : {}),
        project: noProject,
        sessionOnly: true,
        historyLimit: 1,
      })
      sessionId = String((started.state as { session?: { id?: unknown } } | undefined)?.session?.id)
      const earlier = checkpoint(request.prompt, endsWithUser ? lastIndex : request.prompt.length)
      if (earlier) {
        await process.rpc.request("session/context/inject", {
          sessionId,
          input: [{ type: "text", text: earlier }],
          asMessage: false,
        })
      }

      const convert = ConvertVibeStream.make([])
      const done = Promise.withResolvers<ConvertVibeStream.Finished>()
      done.promise.catch(() => undefined)
      const unsubscribe = process.rpc.subscribe((notification) => {
        if (notification.params.sessionId !== undefined && notification.params.sessionId !== sessionId) return
        const out = convert.notification(notification.method, notification.params)
        out.parts.forEach(request.emit)
        if (out.finished) done.resolve(out.finished)
      })
      const offExit = process.onExit(() => done.reject(stoppedError(process)))
      const interrupt = () => {
        if (turnId)
          void process.rpc.request("turn/interrupt", { sessionId, expectedTurnId: turnId }).catch(() => undefined)
      }
      signal.addEventListener("abort", interrupt, { once: true })
      try {
        if (signal.aborted) throw new Error("Aborted")
        const turn = await process.rpc.request("turn/start", { sessionId, message: blocks })
        turnId = String((turn.turn as { id?: unknown } | undefined)?.id)
        if (signal.aborted) interrupt()
        finished = (await done.promise) === "turn"
      } finally {
        unsubscribe()
        offExit()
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
      // Counted before anything else runs, so an event handled meanwhile sees that a step was asked for
      const state = lives.get(request.sessionID) ?? (await live(request.sessionID))
      state.active += 1
      state.runs += 1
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
    release,
    prewarm,
    utility,
    remove: async (sessionID) => {
      const state = await live(sessionID)
      // Not idle while its process is needed below
      state.active += 1
      try {
        await state.queue.catch(() => undefined)
        await releaseHeld(state, "session deleted")
        await state.stopping
        const own = state.process
        const replaced = [...state.replaced]
        // `storage/sessions/delete` refuses the session a process has open, even the one asked. Not `session/stop` first:
        // the process stops answering after it.
        if (own && state.vibeSessionId)
          await own.rpc.request("session/delete", { sessionId: state.vibeSessionId }).catch(() => undefined)
        if (!own && state.vibeSessionId) replaced.push(state.vibeSessionId)
        if (replaced.length > 0) {
          // Every process has the same home, so any idle one can delete them. After a restart there may be none.
          const borrowed = own ?? spares()[0]?.process
          if (!borrowed) makeRoom()
          const process = borrowed ?? (await spawnProcess({ tools: [] }).catch(() => undefined))
          await process?.rpc.request("storage/sessions/delete", { sessionIds: replaced }).catch(() => undefined)
          if (process && !borrowed) await process.stop()
        }
        await stopProcess(state)
      } finally {
        state.active -= 1
      }
      lives.delete(sessionID)
      await deps.store.remove(sessionID)
    },
    close: async () => {
      closed = true
      await warming
      await Promise.all([...warm].map(dropWarm))
      await Promise.all(
        [...lives.values()].map(async (state) => {
          await releaseHeld(state, "opencode is closing")
          await stopProcess(state)
          await state.stopping
        }),
      )
      lives.clear()
      pool.members.delete(member)
    },
  }
}

/** Deletes Vibe sessions from its disk. Returns those that are gone, which includes any that already were. */
async function deleteStored(process: VibeProcess.Interface, sessionIds: readonly string[]) {
  const result = await process.rpc.request("storage/sessions/delete", { sessionIds })
  const kept = Array.isArray(result.kept) ? (result.kept as { id?: unknown; reason?: unknown }[]) : []
  return new Set<unknown>([
    ...(Array.isArray(result.removed) ? result.removed : []),
    ...kept.filter((item) => item.reason === "not_found").map((item) => item.id),
  ])
}

function processKey(launch: Launch) {
  return fingerprint({ tools: launch.tools, key: launch.apiKey, timeouts: launch.timeouts })
}

/** Whether a process started with this output limit can serve a step that asks for `wanted`. None means no limit. */
function roomy(limit: number | undefined, wanted: number | undefined) {
  return limit === undefined || (wanted !== undefined && limit >= wanted / 2)
}

function stoppedError(process: VibeProcess.Interface) {
  return new Error(`Vibe stopped unexpectedly. ${process.stderr().trim()}`.trim())
}

/** opencode's system text, plus what the model must know about Vibe's own tools, which cannot be hidden. */
function systemPrompt(prompt: LanguageModelV3Prompt, tools: readonly VibeSocket.Tool[]) {
  const system = prompt.flatMap((message) => (message.role === "system" ? [message.content] : [])).join("\n\n")
  const names = tools.map((tool) => `opencode.${tool.name}`)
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
  readonly results: readonly { toolCallId: string; toolName: string; text: string; error: boolean }[]
  /** The user messages after the last assistant reply, with images, for `turn/start` and `turn/steer`. */
  readonly users: readonly { readonly blocks: readonly Block[] }[]
  readonly userCount: number
  /** Index in the prompt of the first of `users`, or the end of the prompt. */
  readonly start: number
  /** See `Saved.anchor`. */
  readonly anchor: string | undefined
}

// What opencode's history holds that Vibe has not answered yet: tool results, then new user text
function analyze(prompt: LanguageModelV3Prompt): Tail {
  const lastAssistant = prompt.findLastIndex((message) => message.role === "assistant")
  const after = prompt.slice(lastAssistant + 1)
  const firstUser = after.findIndex((message) => message.role === "user")
  const opening = prompt.find((message) => message.role === "user")
  // Only the text: opencode can replace old images with a note
  const text = opening?.content.find((part) => part.type === "text")
  return {
    results: after.flatMap((message) =>
      message.role === "tool"
        ? message.content.flatMap((part) =>
            part.type === "tool-result"
              ? [{ toolCallId: part.toolCallId, toolName: part.toolName, ...render(part.output) }]
              : [],
          )
        : [],
    ),
    users: after.flatMap((message) =>
      message.role === "user" ? [{ blocks: message.content.flatMap((part, index) => toBlock(part, index)) }] : [],
    ),
    userCount: prompt.filter((message) => message.role === "user").length,
    start: firstUser === -1 ? prompt.length : lastAssistant + 1 + firstUser,
    anchor: opening && fingerprint(text?.type === "text" ? text.text : ""),
  }
}

// What the saved Vibe session still lacks, or as text why it is not a part of opencode's history. Adding to it keeps
// the prompt cache, which a new session loses for the whole conversation.
// Several user messages can wait at once (queued while a step ran), and the first of them may already be in Vibe's
// history from a Vibe turn that was interrupted.
function unseenInput(
  state: Pick<Live, "userSeen" | "anchor" | "calls" | "answered">,
  tail: Tail,
): readonly Block[] | string {
  // Nothing saved by an earlier version to compare with
  if (state.anchor !== undefined && state.anchor !== tail.anchor) return "the history was compacted or edited"
  const skip = state.userSeen - (tail.userCount - tail.users.length)
  if (skip < 0) return "Vibe missed earlier messages"
  if (skip > tail.users.length) return "messages were removed from the history"
  const users = tail.users.slice(skip).flatMap((message) => message.blocks)

  // Calls that ended without their results: the process died, opencode restarted, or it was stopped before the next
  // step. Vibe reads them as interrupted, so with a new message only results that did arrive are worth telling.
  const calls = new Set(state.calls)
  const own = tail.results.length > 0 && tail.results.every((result) => calls.has(result.toolCallId))
  const missing = state.answered && own ? [] : tail.results.filter((result) => !result.error || users.length === 0)
  // Another model made these calls, so its replies are missing too
  if (missing.length > 0 && !own) return "another model made the last tool calls"
  if (users.length === 0 && !own) return "the last step is tried again"
  if (missing.length === 0) return users
  return [
    {
      type: "text",
      text: `These tool calls did finish, after their connection was lost:\n${missing
        .map((result) => `The tool ${result.toolName} ${result.error ? "failed" : "returned"}: ${fit(result.text)}`)
        .join("\n")}`,
    },
    ...(users.length > 0 ? users : CONTINUE),
  ]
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
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64")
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

/** Also replaces halves of a surrogate pair, from the cut or from the tool: Vibe cannot encode one as UTF-8. */
export function fit(text: string) {
  if (text.length <= MAX_RESULT_JSON_CHARS && jsonChars(text) <= MAX_RESULT_JSON_CHARS) return text.toWellFormed()
  const head = shrink(text.slice(0, KEEP_HEAD), KEEP_HEAD_JSON, (part, size) => part.slice(0, size))
  // Not the end of the head again, when it is a short text full of escapes
  const tail = shrink(text.slice(Math.max(head.length, text.length - KEEP_TAIL)), KEEP_TAIL_JSON, (part, size) =>
    part.slice(part.length - size),
  )
  const shown = head.length + tail.length
  return [
    head,
    `[opencode: this result has ${text.length} characters and only ${shown} are shown, so ${text.length - shown} characters in the middle are omitted. The rest cannot be read from a file here. To see it, call the tool again with a narrower request: a line range, a search pattern, or a command that prints less.]`,
    tail,
  ]
    .join("\n")
    .toWellFormed()
}

function jsonChars(text: string) {
  return JSON.stringify(text.toWellFormed()).length
}

function shrink(text: string, limit: number, cut: (text: string, size: number) => string): string {
  const size = jsonChars(text)
  return size <= limit ? text : shrink(cut(text, Math.floor((text.length * limit) / size)), limit, cut)
}

function covers(results: Tail["results"], held: ReadonlyMap<string, unknown>) {
  const ids = new Set(results.map((result) => result.toolCallId))
  return held.size > 0 && [...held.keys()].every((id) => ids.has(id))
}

// The earlier conversation as one factual block. A command-like wording ("acknowledge nothing") was refused by Mistral
// as a prompt injection, so this only states what happened.
function checkpoint(prompt: LanguageModelV3Prompt, end: number) {
  const earlier = prompt.slice(0, end).filter((message) => message.role !== "system")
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

/**
 * The tools in one fixed order, down to the keys of their schemas. They open every request to the model, so any
 * difference there loses the whole prompt cache. opencode can list the same tools in another order (when MCP servers
 * connect), a reused process was given another session's list, and Vibe itself sorts the schema keys of a session it
 * resumed but not those of one it started.
 */
function declareAll(tools: readonly LanguageModelV3FunctionTool[]) {
  return tools.map(declare).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, sortKeys(item)]),
  )
}

function declare(tool: LanguageModelV3FunctionTool): VibeSocket.Tool {
  return {
    namespace: "opencode",
    name: VibeToolNames.exposed(tool.name),
    description: tool.description ?? "",
    inputSchema: sortKeys(tool.inputSchema) as Record<string, unknown>,
    outputSchema: null,
    modelAccess: "direct",
  }
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}
