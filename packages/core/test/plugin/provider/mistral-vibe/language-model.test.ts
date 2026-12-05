import { describe, expect, test } from "bun:test"
import { MistralVibeLanguageModel } from "@opencode/core/plugin/provider/mistral-vibe/language-model/mistral-vibe-language-model"
import { VibeKind } from "@opencode/core/plugin/provider/mistral-vibe/language-model/request-kind"
import type { VibeSessions } from "@opencode/core/plugin/provider/mistral-vibe/vibe/session"
import { Provider } from "@opencode/schema/provider"

const headers = { [VibeKind.SESSION_HEADER]: "ses_test", [VibeKind.HEADER]: "primary" }

async function effortFor(chosen?: string) {
  const seen: VibeSessions.Request[] = []
  const model = new MistralVibeLanguageModel.Model(
    "mistral-large-4-0",
    {
      run: async (request) => {
        seen.push(request)
      },
      utility: async () => {},
    },
    undefined,
    {},
  )
  const result = await model.doStream({
    prompt: [],
    headers,
    ...(chosen ? { providerOptions: { [Provider.ID.mistralVibe]: { effort: chosen } } } : {}),
  })
  const reader = result.stream.getReader()
  while (!(await reader.read()).done) {}
  return seen[0]?.effort
}

describe("Vibe thinking effort", () => {
  // Vibe 3.2.1 starts a narrowed level set (off/high, low/high/max) on "high" when `reasoningEffort` is omitted.
  // That does not reach opencode's models, because every catalog entry carries its own `thinking` (observed: "high"
  // for all six on 3.2.0), so the provider sends nothing unless a variant is picked and the catalog value stands.
  test("no variant picked sends no effort, so the catalog's own thinking level stands", async () => {
    expect(await effortFor()).toBeUndefined()
  })

  test("a picked variant is sent as it is", async () => {
    expect(await effortFor("low")).toBe("low")
  })
})
