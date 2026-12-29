export * as VibeProcess from "./process.js"

import { spawn } from "node:child_process"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { VibeEnv } from "./env.js"
import { VibeRpc } from "./rpc.js"
import { VibeSocket } from "./socket.js"

/**
 * `runtime/updated` repeats Vibe's whole configuration (about 150 KB) every turn, three quarters of all it sends, and
 * nothing here reads it. Vibe always sends the notifications that carry an `eventId`, whatever is listed.
 */
const DISABLED_NOTIFICATIONS = ["runtime/updated", "storage/usage/updated"]

export type Spawn = (
  executable: string,
  args: string[],
  options: { env: Record<string, string>; cwd: string },
) => ChildProcessWithoutNullStreams

export const realSpawn: Spawn = (executable, args, options) =>
  spawn(executable, args, { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] })

export interface Options {
  readonly executable: string
  readonly env: Record<string, string>
  readonly cwd: string
  readonly tools: readonly VibeSocket.Tool[]
  readonly clientVersion: string
  readonly spawn?: Spawn
  /** How long Vibe has to connect and answer the handshake. */
  readonly startTimeoutMs?: number
  /** How long a stopped process may take to exit after its stdin closes, before it is killed by PID. */
  readonly stopGraceMs?: number
}

export interface Interface {
  readonly pid: number | undefined
  readonly rpc: VibeRpc.Interface
  readonly vibeVersion: string | undefined
  /** The `initialize` response, which carries `serverInfo.version`. */
  readonly info: Record<string, unknown>
  /** Where `tools/call` requests go. Set by the session that owns the process. */
  readonly onCall: (handler: ((call: VibeSocket.Call) => void) | undefined) => void
  /** Resolves with the exit code once Vibe's process is gone. */
  readonly exited: Promise<number | null>
  /**
   * Calls the listener once Vibe's process is gone, at once when it already is. Returns how to stop listening, which
   * every step must do: what a listener captures (a step's whole prompt) stays in memory while the process lives.
   */
  readonly onExit: (listener: () => void) => () => void
  readonly stderr: () => string
  /** Closes stdin (Vibe exits 0), kills the recorded PID after the grace period, removes the socket folder. */
  readonly stop: () => Promise<void>
}

/**
 * Starts `vibe-app-server --agent-socket`, in this order: the socket listens first, because Vibe connects and runs
 * `agent/initialize` during startup, before it reads stdio. Then stdio `initialize`.
 * Vibe processes are only ever stopped by the PID recorded here, never by name: names match the user's own sessions.
 */
export async function start(options: Options): Promise<Interface> {
  let handler: ((call: VibeSocket.Call) => void) | undefined
  const socket = await VibeSocket.listen({
    tools: options.tools,
    onCall: (call) => {
      if (handler) return handler(call)
      call.answer({ error: { message: "opencode is not ready for tool calls yet" } })
    },
  })

  const child = await Promise.try(() =>
    (options.spawn ?? realSpawn)(options.executable, ["--agent-socket", socket.path], {
      env: options.env,
      cwd: options.cwd,
    }),
  ).catch(async (error: unknown) => {
    await socket.close()
    throw error
  })
  let stderr = ""
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-8000)
  })
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code))
    child.once("error", () => resolve(null))
  })
  const exitListeners = new Set<() => void>()
  let gone = false
  void exited.then(() => {
    gone = true
    const listeners = [...exitListeners]
    exitListeners.clear()
    listeners.forEach((listener) => listener())
  })
  const rpc = VibeRpc.make(child)
  const pid = child.pid

  const stop = async () => {
    child.stdin.end()
    const grace = options.stopGraceMs ?? 10_000
    const timer = setTimeout(() => {
      if (pid !== undefined && child.exitCode === null) child.kill("SIGKILL")
    }, grace)
    await exited
    clearTimeout(timer)
    await socket.close()
  }

  const timeout = options.startTimeoutMs ?? 60_000
  const startTimer: { current?: ReturnType<typeof setTimeout> } = {}
  const failed = await Promise.race([
    socket.ready.then(() => undefined),
    exited.then((code) => new Error(`Vibe exited with code ${code ?? "unknown"} before it started. ${stderr.trim()}`)),
    new Promise<Error>((resolve) => {
      startTimer.current = setTimeout(() => resolve(new Error("Vibe did not start in time")), timeout)
      startTimer.current.unref()
    }),
  ])
    .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
    .finally(() => clearTimeout(startTimer.current))
  if (failed) {
    await stop()
    throw failed
  }
  const handshake = await socket.ready

  // Vibe lends the account sign-in only to its own entrypoints; any other client stays on the API key path
  const account = options.env[VibeEnv.ACCOUNT_FLAG] === "1"
  const info = await rpc
    .request("initialize", {
      clientInfo: {
        name: "opencode",
        version: options.clientVersion,
        ...(account ? { entrypoint: "programmatic" } : {}),
      },
      capabilities: { callbackKinds: [], disabledNotifications: DISABLED_NOTIFICATIONS },
    })
    .then((result) => {
      // Never run on an API key in place of the account the user picked
      if (account && result.cliAuthMechanism !== "oidc")
        throw new Error("This Vibe did not use the Mistral account sign-in. Update Vibe or connect with an API key.")
      return result
    })
    .catch(async (error: unknown) => {
      await stop()
      throw error
    })
  rpc.notify("initialized")

  return {
    pid,
    // Vibe reports a missing sign-in as a missing API key, which would send the user the wrong way
    rpc: account
      ? {
          ...rpc,
          request: (method, params) =>
            rpc.request(method, params).catch((error: unknown) => {
              if (error instanceof VibeRpc.Error && error.code === "unauthorized")
                throw new VibeRpc.Error(
                  error.code,
                  "Not signed in to your Mistral account. Connect Mistral Vibe again to sign in.",
                  error.data,
                )
              throw error
            }),
        }
      : rpc,
    vibeVersion: handshake.vibeVersion,
    info,
    onCall: (next) => {
      handler = next
    },
    exited,
    onExit: (listener) => {
      if (gone) {
        listener()
        return () => {}
      }
      exitListeners.add(listener)
      return () => void exitListeners.delete(listener)
    },
    stderr: () => stderr,
    stop,
  }
}
