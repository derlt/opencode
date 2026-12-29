export * as VibeRpc from "./rpc.js"

import { Option, Schema } from "effect"
import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"

export class Error extends globalThis.Error {
  constructor(
    readonly code: string | number | undefined,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

export interface Notification {
  readonly method: string
  readonly params: Record<string, unknown>
}

export interface Interface {
  readonly request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** Every JSON-RPC notification must carry `params`: a bare one makes Vibe's server exit. */
  readonly notify: (method: string, params?: Record<string, unknown>) => void
  readonly subscribe: (listener: (notification: Notification) => void) => () => void
  /** Resolves when the child's stdout ends. */
  readonly closed: Promise<void>
}

type Pending = { resolve: (value: Record<string, unknown>) => void; reject: (error: globalThis.Error) => void }

// Vibe's first snapshot alone is over 64 KB, and readline has no line limit.
export function make(child: { readonly stdin: Writable; readonly stdout: Readable }): Interface {
  const pending = new Map<number, Pending>()
  const listeners = new Set<(notification: Notification) => void>()
  let next = 1
  let ended = false

  const send = (message: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify(message) + "\n")
  }

  // A write to a child that just exited fails with EPIPE, and an unhandled stream error would crash opencode
  child.stdin.on("error", () => {})

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on("line", (line) => {
    const message = parse(line)
    if (!message) return
    const id = message.id
    if (typeof id === "number" && (message.result !== undefined || message.error !== undefined)) {
      const waiting = pending.get(id)
      if (!waiting) return
      pending.delete(id)
      if (message.error === undefined) return waiting.resolve(asRecord(message.result))
      const failure = asRecord(message.error)
      return waiting.reject(
        new Error(
          typeof failure.code === "string" || typeof failure.code === "number" ? failure.code : undefined,
          typeof failure.message === "string" ? failure.message : "Vibe returned an error",
          failure.data,
        ),
      )
    }
    // opencode declares no callback kinds, so Vibe has no server requests to send. Only notifications arrive.
    if (typeof message.method !== "string" || id !== undefined) return
    const notification = { method: message.method, params: asRecord(message.params) }
    listeners.forEach((listener) => listener(notification))
  })

  const closed = new Promise<void>((resolve) => {
    lines.once("close", () => {
      ended = true
      pending.forEach((waiting) => waiting.reject(new Error("closed", "Vibe closed before it answered")))
      pending.clear()
      resolve()
    })
  })

  return {
    request: (method, params = {}) => {
      if (ended) return Promise.reject(new Error("closed", "Vibe is not running"))
      const id = next++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        send({ jsonrpc: "2.0", id, method, params })
      })
    },
    notify: (method, params = {}) => {
      if (!ended) send({ jsonrpc: "2.0", method, params })
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    closed,
  }
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

function parse(line: string): Record<string, unknown> | undefined {
  const value = decodeJson(line)
  return Option.isSome(value) && isRecord(value.value) ? value.value : undefined
}

// Not a copy: this runs for every streamed token
function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
