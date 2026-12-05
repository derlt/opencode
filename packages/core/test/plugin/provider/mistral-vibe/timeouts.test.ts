import { describe, expect, test } from "bun:test"
import { requestTimeouts } from "@opencode/core/plugin/provider/mistral-vibe/aisdk"
import { VibeProvider } from "@opencode/core/plugin/provider/mistral-vibe/provider"

describe("Mistral Vibe request timeouts", () => {
  test("a call that stalls is retried after a minute, not after opencode's five", () => {
    expect(VibeProvider.HEADER_TIMEOUT_MS).toBe(180_000)
    expect(requestTimeouts({}).headerMs).toBe(VibeProvider.HEADER_TIMEOUT_MS)
  })

  test("a header timeout in the provider's settings replaces the default, and false switches it off", () => {
    expect(requestTimeouts({ headerTimeout: 120_000 }).headerMs).toBe(120_000)
    expect(requestTimeouts({ headerTimeout: false }).headerMs).toBe(false)
  })

  test("the silence between chunks keeps opencode's default unless set", () => {
    expect(requestTimeouts({}).chunkMs).toBe(900_000)
    expect(requestTimeouts({ chunkTimeout: 30_000 }).chunkMs).toBe(30_000)
  })
})
