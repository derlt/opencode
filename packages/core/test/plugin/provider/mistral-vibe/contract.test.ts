import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { VibeProbe } from "@opencode/core/plugin/provider/mistral-vibe/vibe/probe"
import { PROTOCOL_VERSION } from "@opencode/core/plugin/provider/mistral-vibe/vibe/socket"

// contract.json is the one place a Vibe version is written down. scripts/vibe-check.sh reads it to
// compare the newest release, and this test keeps the code and the recorded fixtures honest with it:
// bump testedMax only after the canary passes. The fixtures may stay at an older tag.
const contract = JSON.parse(
  readFileSync(join(import.meta.dir, "../../../../src/plugin/provider/mistral-vibe/contract.json"), "utf8"),
) as { min: string; testedMax: string; protocolVersion: number; fixtureTag: string }

describe("Vibe contract", () => {
  test("the provider's minimum version is the contract's", () => {
    expect(VibeProbe.MIN_VERSION).toBe(contract.min)
  })

  test("the agent socket protocol version is the contract's", () => {
    expect(PROTOCOL_VERSION).toBe(contract.protocolVersion)
  })

  test("the tested range is not below the minimum", () => {
    expect(VibeProbe.supported(contract.testedMax, contract.min)).toBe(true)
  })

  test("the recorded fixtures are not newer than the tested version", () => {
    // Recordings may stay at an older release: the wire changed only additively from 3.2.0 through 3.2.2.
    // What must never happen is fixtures from a release we have not tested being replayed as if tested.
    expect(VibeProbe.supported(contract.testedMax, contract.fixtureTag.replace(/^v/, ""))).toBe(true)
  })
})
