export * as VibeSocket from "./socket.js"

import { Option, Schema } from "effect"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import type { Server, Socket } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"

export const PROTOCOL_VERSION = 2

export interface Tool {
  readonly namespace: "opencode"
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly outputSchema: null
  readonly modelAccess: "direct"
}

/**
 * A tool error is a field of the result, not a JSON-RPC error: Vibe reads `error` as an error the model sees, while a
 * JSON-RPC error reply is a malformed reply and shows the model a confusing validation message instead.
 */
export interface Answer {
  readonly output?: string
  readonly error?: { readonly message: string; readonly code?: string }
}

/**
 * One `tools/call` from Vibe. Vibe's connection stays open until `answer`, which is why a call can be held for as long
 * as opencode needs (permission prompts, long commands).
 */
export interface Call {
  readonly callbackId: string
  /** `opencode.<name>`, as declared. */
  readonly name: string
  readonly input: unknown
  readonly toolCallId: string
  /** Set when a Vibe subagent made the call. Subagents are off, so such a call is refused. */
  readonly parentSessionId?: string
  readonly answer: (answer: Answer) => void
  /** Resolves when Vibe closes its side before opencode answered: the cancel signal for a held call. */
  readonly closed: Promise<void>
}

export interface Handshake {
  /** What Vibe sent in `agent/initialize`. */
  readonly vibeVersion?: string
}

export interface Interface {
  readonly path: string
  /** The first handshake: resolves once Vibe has been answered, or rejects with the reason it was not. */
  readonly ready: Promise<Handshake>
  readonly close: () => Promise<void>
}

export interface Options {
  readonly tools: readonly Tool[]
  /** Positive and finite. Long, so that opencode's own tool timeouts apply instead of Vibe's. */
  readonly toolTimeoutSeconds?: number
  readonly onCall: (call: Call) => void
}

/**
 * The agent socket Vibe connects to (`vibe-app-server --agent-socket`): one JSON-RPC request per connection.
 * The folder is 0700 and the socket 0600, and the path stays short because a socket path is limited to 104 bytes.
 */
export async function listen(options: Options): Promise<Interface> {
  const folder = await mkdtemp(path.join(tmpdir(), "ocv-"))
  await chmod(folder, 0o700)
  const socketPath = path.join(folder, "s")
  const handshake = Promise.withResolvers<Handshake>()
  // A failed handshake is reported through `ready`. Nobody awaiting it is not an unhandled rejection.
  handshake.promise.catch(() => {})

  const server = createServer((connection) => serve(connection, options, handshake))
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, resolve)
  }).catch(async (error: unknown) => {
    await rm(folder, { recursive: true, force: true })
    throw error
  })
  await chmod(socketPath, 0o600)

  return {
    path: socketPath,
    ready: handshake.promise,
    close: async () => {
      await closeServer(server)
      await rm(folder, { recursive: true, force: true })
    },
  }
}

function serve(connection: Socket, options: Options, handshake: PromiseWithResolvers<Handshake>) {
  let buffer = ""
  let handled = false
  const closed = Promise.withResolvers<void>()
  let answered = false
  connection.setEncoding("utf8")
  connection.on("close", () => closed.resolve())
  connection.on("error", () => closed.resolve())
  connection.on("data", (chunk: string) => {
    if (handled) return
    // Only the new chunk can hold the line's end: a tool input can be megabytes in small chunks
    const end = chunk.indexOf("\n")
    if (end === -1) {
      buffer += chunk
      return
    }
    handled = true
    const request = parse(buffer + chunk.slice(0, end))
    // The connection stays open while the call is held, for hours when it waits on a permission
    buffer = ""
    if (!request) return connection.end()
    const reply = (result: Record<string, unknown>) => {
      if (answered || connection.destroyed) return
      answered = true
      connection.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n")
    }
    const rpcFail = (code: number, message: string) => {
      if (answered || connection.destroyed) return
      answered = true
      connection.end(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code, message } }) + "\n")
    }

    if (request.method === "agent/initialize") {
      const version = request.params.protocolVersion
      if (version !== PROTOCOL_VERSION) {
        handshake.reject(
          new Error(`Vibe speaks agent socket protocol ${String(version)}, opencode speaks ${PROTOCOL_VERSION}`),
        )
        return rpcFail(-32602, "unsupported protocol version")
      }
      reply({
        protocolVersion: PROTOCOL_VERSION,
        tools: options.tools,
        toolTimeoutSeconds: options.toolTimeoutSeconds ?? 86400,
      })
      handshake.resolve({
        vibeVersion: typeof request.params.vibeVersion === "string" ? request.params.vibeVersion : undefined,
      })
      return
    }

    if (request.method === "tools/call") {
      const params = request.params
      const caller = record(params.caller)
      return options.onCall({
        callbackId: String(params.callbackId),
        name: String(params.name),
        input: params.input,
        toolCallId: String(params.toolCallId),
        parentSessionId: typeof caller.parentSessionId === "string" ? caller.parentSessionId : undefined,
        answer: (answer) =>
          reply(
            answer.error
              ? { error: { message: answer.error.message, code: answer.error.code ?? null } }
              : { output: answer.output ?? "" },
          ),
        closed: closed.promise,
      })
    }
    rpcFail(-32601, "unknown method")
  })
}

function closeServer(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

function parse(line: string): { id: unknown; method: string; params: Record<string, unknown> } | undefined {
  const value = decodeJson(line)
  if (Option.isNone(value)) return undefined
  const request = record(value.value)
  if (typeof request.method !== "string") return undefined
  return { id: request.id, method: request.method, params: record(request.params) }
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
