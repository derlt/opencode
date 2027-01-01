import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { VibeEnv } from "@opencode/core/plugin/provider/mistral-vibe/vibe/env"
import { VibeProcess } from "@opencode/core/plugin/provider/mistral-vibe/vibe/process"
import type { VibeSocket } from "@opencode/core/plugin/provider/mistral-vibe/vibe/socket"

const fake = new URL("./lib/fake-vibe.ts", import.meta.url).pathname

const tools: VibeSocket.Tool[] = [
  {
    namespace: "opencode",
    name: "lookup",
    description: "Look up a value",
    inputSchema: { type: "object", properties: { key: { type: "string" } } },
    outputSchema: null,
    modelAccess: "direct",
  },
]

const start = (mode = "ok", extra: Record<string, string> = {}) =>
  VibeProcess.start({
    executable: process.execPath,
    env: { ...process.env, FAKE_VIBE_MODE: mode, ...extra } as Record<string, string>,
    cwd: process.cwd(),
    tools,
    clientVersion: "test",
    startTimeoutMs: 10_000,
    stopGraceMs: 2_000,
    spawn: (executable, args, options) =>
      spawn(executable, [fake, ...args], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] }),
  })

describe("VibeProcess", () => {
  const signedIn = VibeEnv.make({ home: "/tmp/home", apiKey: VibeEnv.ACCOUNT, inherited: {} })

  test("account sign-in turns the sign-in flag on and never passes a key", () => {
    expect(signedIn.VIBE_CLI_OIDC_ENABLED).toBe("1")
    expect(signedIn.MISTRAL_API_KEY).toBeUndefined()
    const keyed = VibeEnv.make({ home: "/tmp/home", apiKey: "secret", inherited: { VIBE_CLI_OIDC_ENABLED: "1" } })
    expect(keyed.VIBE_CLI_OIDC_ENABLED).toBeUndefined()
  })

  test("account sign-in identifies as programmatic, and refuses to run on a key instead", async () => {
    const vibe = await start("ok", signedIn)
    expect(vibe.info.cliAuthMechanism).toBe("oidc")
    await vibe.stop()
    await expect(start("no-account", signedIn)).rejects.toThrow("did not use the Mistral account sign-in")
  })

  test("a missing sign-in is not reported as a missing API key", async () => {
    const vibe = await start("signed-out", signedIn)
    try {
      await expect(vibe.rpc.request("session/start", {})).rejects.toThrow("Not signed in to your Mistral account")
    } finally {
      await vibe.stop()
    }
  })

  test("handshakes on the socket, initializes over stdio, and runs a held tool call to the end", async () => {
    const vibe = await start()
    try {
      expect(vibe.vibeVersion).toBe("3.2.0")
      expect(vibe.info.cliAuthMechanism).toBe("api_key")

      const seen: string[] = []
      vibe.rpc.subscribe((notification) => seen.push(notification.method))
      vibe.onCall((call) => {
        expect(call.name).toBe("opencode.lookup")
        expect(call.input).toEqual({ key: "alpha" })
        // held: answer later
        setTimeout(() => call.answer({ output: "value-42" }), 50)
      })

      const started = await vibe.rpc.request("session/start", {})
      expect((started.state as { session: { id: string } }).session.id).toBe("sess-1")
      const turn = Promise.withResolvers<void>()
      vibe.rpc.subscribe((notification) => notification.method === "turn/completed" && turn.resolve())
      await vibe.rpc.request("turn/start", { sessionId: "sess-1", message: [] })
      await turn.promise
      expect(seen).toContain("history/entryAdded")
      expect(seen.at(-1)).toBe("turn/completed")
    } finally {
      await vibe.stop()
    }
    expect(await vibe.exited).toBe(0)
  })

  test("a Vibe on another socket protocol version fails the start with that reason", async () => {
    await expect(start("bad-handshake")).rejects.toThrow("agent socket protocol 3")
  })

  test("the environment drops inherited VIBE_* and keys, then sets the provider's own", () => {
    const env = VibeEnv.make({
      home: "/data/mistral-vibe/home",
      apiKey: "secret",
      inherited: { PATH: "/bin", VIBE_HOME: "/home/me/.vibe", VIBE_MODELS: "[]", MISTRAL_API_KEY: "mine" },
    })
    expect(env.PATH).toBe("/bin")
    expect(env.VIBE_HOME).toBe("/data/mistral-vibe/home")
    expect(env.VIBE_MODELS).toBeUndefined()
    expect(env.MISTRAL_API_KEY).toBe("secret")
    expect(env.VIBE_INCLUDE_PROJECT_CONTEXT).toBe("false")
    expect(env.VIBE_DISABLED_SKILLS).toBe('["*"]')
    const timed = VibeEnv.make({
      home: "/h",
      headerTimeoutSeconds: 300,
      chunkTimeoutSeconds: 900,
      maxOutputTokens: 4096,
      inherited: {},
    })
    expect(timed).toMatchObject({
      VIBE_API_TIMEOUT: "300",
      VIBE_API_STREAM_IDLE_TIMEOUT: "900",
      VIBE_AGENT_MAX_OUTPUT_TOKENS: "4096",
    })
  })

  test("an empty model list is not sent, because Vibe rejects it and ignores the variable with a vague warning", () => {
    expect(VibeEnv.make({ home: "/h", models: [], inherited: {} }).VIBE_MODELS).toBeUndefined()
    const env = VibeEnv.make({
      home: "/h",
      models: [{ name: "n", alias: "a", autoCompactThreshold: 5 }],
      inherited: {},
    })
    expect(JSON.parse(env.VIBE_MODELS!)).toEqual([
      { name: "n", alias: "a", provider: "mistral", auto_compact_threshold: 5 },
    ])
  })
})
