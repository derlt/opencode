import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { VibeEnv } from "@opencode/core/plugin/provider/mistral-vibe/vibe/env"
import { VibeLogin } from "@opencode/core/plugin/provider/mistral-vibe/vibe/login"

const fake = new URL("./lib/fake-vibe.ts", import.meta.url).pathname

const signIn = (mode = "ok") =>
  VibeLogin.start({
    executable: process.execPath,
    env: {
      ...process.env,
      ...VibeEnv.make({ home: "/tmp/home", apiKey: VibeEnv.ACCOUNT, inherited: {} }),
      FAKE_VIBE_MODE: mode,
    } as Record<string, string>,
    cwd: process.cwd(),
    clientVersion: "test",
    pollMs: 5,
    stopGraceMs: 2_000,
    spawn: (executable, args, options) =>
      spawn(executable, [fake, ...args], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] }),
  })

describe("VibeLogin", () => {
  test("shows the device code and completes once it is approved", async () => {
    const attempt = await signIn()
    try {
      expect(attempt.userCode).toBe("ABCD")
      expect(attempt.verificationUri).toBe("https://auth.example/verify")
      expect(attempt.url).toBe("https://auth.example/verify?user_code=ABCD")
      expect(attempt.expiresAt).toBeGreaterThan(Date.now())
      await attempt.completed()
    } finally {
      await attempt.close()
    }
  })

  test("reports why a sign-in failed", async () => {
    const attempt = await signIn("sign-in-failed")
    try {
      await expect(attempt.completed()).rejects.toThrow("The sign-in was denied")
    } finally {
      await attempt.close()
    }
  })
})
