export * as VibeLogin from "./login.js"

import { VibeProcess } from "./process.js"

export interface Attempt {
  /** The verification page with the code filled in, when Vibe gives one. */
  readonly url: string
  readonly verificationUri: string
  readonly userCode: string
  readonly expiresAt?: number
  /** Resolves once the user approved the code and Vibe saved the tokens. */
  readonly completed: () => Promise<void>
  readonly close: () => Promise<void>
}

export interface Options extends Omit<VibeProcess.Options, "executable" | "tools"> {
  readonly executable: string | undefined
  readonly pollMs?: number
}

/**
 * Signs in to a Mistral account with a device code, so it works on a machine with no browser. Vibe runs the flow
 * (`setup/oidc-*`) and stores the tokens; opencode only shows the code and waits.
 */
export async function start(options: Options): Promise<Attempt> {
  if (!options.executable) throw new Error("Vibe is not installed. Install it with `uv tool install mistral-vibe`.")
  const vibe = await VibeProcess.start({ ...options, executable: options.executable, tools: [] })
  let closed = false
  const close = async () => {
    closed = true
    await vibe.stop()
  }

  try {
    const { attemptId } = await vibe.rpc.request("setup/oidc-start", { flow: "device" })
    const poll = async () => {
      if (closed) throw new Error("The sign-in was cancelled")
      const state = await vibe.rpc.request("setup/oidc-poll", { attemptId })
      if (state.status === "failed")
        throw new Error(typeof state.detail === "string" ? state.detail : "The Mistral sign-in failed")
      return state
    }
    const wait = () => new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 2_000))
    const code = async (tries: number): Promise<Record<string, unknown>> => {
      const state = await poll()
      if (typeof state.userCode === "string" && typeof state.verificationUri === "string") return state
      if (tries <= 0) throw new Error("Vibe did not return a sign-in code")
      await wait()
      return code(tries - 1)
    }
    const state = await code(15)
    const verificationUri = String(state.verificationUri)
    const completed = async (): Promise<void> => {
      if ((await poll()).status === "completed") return
      await wait()
      return completed()
    }
    return {
      url: typeof state.verificationUriComplete === "string" ? state.verificationUriComplete : verificationUri,
      verificationUri,
      userCode: String(state.userCode),
      ...(typeof state.expiresIn === "number" ? { expiresAt: Date.now() + state.expiresIn * 1000 } : {}),
      completed,
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
