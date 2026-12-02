export * as VibeHome from "./home.js"

import { mkdir } from "node:fs/promises"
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
