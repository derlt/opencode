export * as VibeHome from "./home.js"

import { mkdir, rm } from "node:fs/promises"
import path from "node:path"

/** The private VIBE_HOME, `<data>/mistral-vibe/home`. */
export function folder(dataDir: string) {
  return path.join(dataDir, "mistral-vibe", "home")
}

export async function ensure(dataDir: string) {
  const home = folder(dataDir)
  await mkdir(home, { recursive: true, mode: 0o700 })
  return home
}

/**
 * Pins the sign-in method Vibe uses in this home. Without the pin Vibe would infer it, and an API key left in the
 * keyring would win over the account.
 */
export async function pin(home: string, account: boolean) {
  const file = path.join(home, "auth_mechanism.json")
  if (!account) return rm(file, { force: true })
  await Bun.write(file, JSON.stringify({ version: 1, mechanism: "oidc", source: "explicit" }))
}
