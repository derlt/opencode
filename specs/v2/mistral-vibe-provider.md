# Mistral Vibe Provider

Status: Draft. Written against opencode v2.4.1 and `mistral-vibe` 3.2.0 (tag `v3.2.0`), read from source and then tested (see [Spike Results](#spike-results)).

Facts are marked **[verified]** when read in the Vibe source, with the file, and **[unverified]** when inferred. Every unverified item has a spike check in [Spike Checklist](#spike-checklist). Source paths are relative to the Vibe repository root, at tag `v3.2.0`.

Vocabulary: a **Vibe turn** is Vibe's unit of work, from a user message until Vibe's agent loop goes idle. It can span many opencode steps. opencode's own "turn" means something else (AGENTS.md), so this spec never says "turn" alone.

## Spike Results

Run on 2026-12-02 against Vibe 3.2.0 on a 4-core Linux VPS, with a real Mistral API key, a private `VIBE_HOME` and the environment from [Vibe Settings](#vibe-settings). A small Python harness played opencode's side: the Unix socket server plus a stdio JSON-RPC client. Recorded sessions, with the key removed, are fixtures for the tests in `packages/core/test/plugin/provider/mistral-vibe/fixtures/`. The harness itself is not part of this repository. Facts below that say **[tested]** were observed; the rest of the spec is unchanged from reading source.

| ID | Result |
|---|---|
| S1 | **Pass.** `vibe-app-server --agent-socket` calls `agent/initialize` on our socket, a stdio session offers `opencode.lookup`, the model called it directly ("directly available as a function, not through run_typescript"), the answer came back and the Vibe turn completed. Server exits 0 when stdin closes. |
| S2 | **Answered.** Entry, patch and usage shapes recorded. See [Streaming and event conversion](#streaming-and-event-conversion). |
| S3 | **Pass.** Parallel calls arrive together (10 ms apart, one model response, distinct `toolCallId`s). Answers may come in any order. A call held **660 s** survived and the turn completed (`toolTimeoutSeconds: 86400`). |
| S4 | **Fails as designed, with a workaround.** `disabledTools`, `enabledTools`, env filters and agent profiles do **not** hide Vibe's built-in tools from the model. Vibe denies them instead. See [Tools](#tools). |
| S5 | **Answered.** `session/settings/update` only takes `maxTurns` and `maxTokens`. A new `systemPrompt` on `session/resume` **does** apply. |
| S6 | **Pass.** `clientUserMessageId` becomes the user entry ID. `session/rewind` with `inplace: true` truncates correctly. `session/context/inject` reaches the model. |
| S7 | **Partly.** API key path works and `cliAuthMechanism` reports `api_key` under `programmatic`. A pinned `oidc` is reported as `oidc` and fails cleanly without a sign-in. Real account sign-in **not tested** (no sign-in on this machine). |
| S8 | **Pass.** All `VIBE_*` values in the table took effect, JSON lists included, with `VIBE_STRICT_CONFIG=1`. |
| S9, S10 | **Answered.** Tools fixed at process start. No PTY needed; stdin close ends the server with exit 0. |
| S11 | **No.** A second `session/start` on one connection replaces the first session. A throwaway session needs its own process. |
| S12 | Unchanged from the source reading. |
| S13 | Not needed: S1 passed. |
| S14 | About **250 MB** per process, **0.1 s** CPU per 20 s idle, cold start **~8 s** to first output (4.3 s to `initialize`, 2.5 s to `session/start`, 1.7 s to first model output). Five processes started at once were all ready in 10 s. |
| S15 | **Same on both paths.** Rerun with `VIBE_EXPERIMENTAL_LOCAL_RUNTIME_SESSION_API=false` (confirmed `false` in `config/effective/read`): the single call, parallel calls (10 ms apart, reverse-order answers), interrupt (Vibe closed its connection, `turn/completed: interrupted` in 60 ms), steer, the tool list the model sees, and the entry/usage/socket ordering were all identical. Not covered on either path: crash recovery (S18). |

### Findings that change the design

1. **Vibe's built-in tools cannot be hidden, only denied.** The model is told it has `bash`, `read_file`, `write_file`, `edit`, `run_typescript`, `skill` and `search_tool_functions`, plus five Vibe skills. Calls to the file and shell tools are refused with "denied by approval policy" and never run **[tested]**. `run_typescript` does run, but its sandbox has no `Deno`, no process and no filesystem API, and its `tools.file_system.*` calls are denied **[tested]**, so it cannot bypass opencode's permissions. So the provider does not require Vibe to offer only `opencode.*`; see [Tools](#tools).
2. **`initialized` must carry `params`.** A bare `{"jsonrpc":"2.0","method":"initialized"}` makes the server exit with a validation error **[tested]**. Every notification needs `"params": {}` at least.
3. **Deleting a session** is `session/delete` on the attached session (instant, files gone) or `storage/sessions/delete` from a process with nothing attached (0.7 s). After `session/stop` the process stops answering, so stop is only the last step before closing stdin **[tested]**.
4. **Vibe's own prompt costs about 4,500 tokens** on every request (prompt plus the schemas of its built-in tools) **[tested: `contextTokens` 4,520 with one tool]**. It is paid on top of opencode's prompt.
5. **Vibe's home gets read-only files** (its plugin cache), so removing the private home needs `chmod -R u+w` first **[tested]**.
6. **Some opencode tool names are reserved and `session/start` fails with them.** Declaring a direct tool named `edit` fails with `direct tool name "edit" conflicts with a built-in tool` (`SessionConfigRejectedError`) **[tested]**. Reserved direct names, read in `harness/core` (`resolved/mod.rs`, `assembly.rs`, `file_system/mod.rs`): `read_file`, `write_file`, `edit`, `bash`, `sleep`, `wait`, `run_typescript`, `search_tool_functions`, Vibe's sign-in tool names, and `skill` while skills are enabled **[verified, not each one run]**. opencode's own `edit`, `bash` and `skill` collide, so the provider must give those a different model-facing name (spike: `edit_file`, `shell`, which worked; S31, 2026-12-03, Vibe 3.2.0: `load_skill` is accepted too **[tested]**, while `skill` is rejected with "The 'skill' tool is built in; set builtins.skills to false to declare one" and `edit` with "conflicts with a built-in tool") and map it back, in both directions, when it converts history. `read`, `glob` and `grep` were accepted **[tested]**. The name list can change between Vibe releases, so a session-start rejection like this one must fail the step with Vibe's message, not retry.
7. **The model still tries denied built-ins on real tasks.** 9 of 9 runs did even with the prompt line (1.4 attempts per run against 6.6 without) **[tested, S16]**, and Vibe's `self.sleep` is advertised and **runs**. Both are harmless (denied or only a delay) but they cost model calls, so the provider ignores them as designed and counts them in its logs.
8. **Long tool results make the model loop, so the provider cuts them first.** At about 15,000 characters Vibe replaces a result with an excerpt and tells the model to read a saved file with tools that are denied; the model then retries and re-calls the tool (S21). `fit()` in `vibe/session.ts` keeps the first 8,000 and last 3,000 characters of any result over 12,000 and says how many were omitted and to call the tool again with a narrower request. **[tested]** With it, a 85 KB result was handled in 12 s: the model saw the end marker, said the middle was omitted and asked for a narrower search. Without it, the same kind of result ran over 300 s.
9. **Images in tool results cannot reach the model as images.** They arrive as base64 text, which costs tens of thousands of tokens and leads the model to decode it with `run_typescript` (S21). The provider replaces any non-text part of a tool result with `[<type> omitted: Mistral Vibe cannot take files or images in tool results]`.
10. **User images go inline.** The provider sends an image part of a user message as an `inline` base64 attachment and replaces any other file with a note (S30). A model without image input would get an expensive description by Vibe, so opencode must not offer it images (its catalog entry already says text only).

## Decisions

| Topic | Decision | Why |
|---|---|---|
| How tools reach the model | Vibe's agent socket: `vibe-app-server --agent-socket PATH`, with opencode serving its tools on that Unix socket as `modelAccess: "direct"`. | The only route available today that gives direct tools and a configurable tool timeout (see [Tools](#tools)). No upstream change needed. |
| Login | API key now. Account sign-in by identifying as the `programmatic` entrypoint, only after Mistral agrees in writing. | Vibe uses account sign-in only for its own entrypoints. |
| Settings isolation | Private `VIBE_HOME` owned by opencode. | The user's `~/.vibe/hooks.toml` and tools cannot be turned off by any setting. Sign-in tokens live in the system keyring, so a private home keeps them. |
| Processes | One `vibe-app-server` per opencode session. | `--agent-socket` cannot be combined with `--multiplex`, and the socket's tools are fixed when the process starts. |
| Platforms | macOS and Linux. Not Windows in v1. | The agent socket is a Unix socket and Vibe does not support it on Windows. |
| Vibe's own tools | Cannot be hidden. Tell the model in the system prompt that only `opencode.*` tools work, let Vibe deny the rest, and abort a step if a Vibe built-in ever actually succeeds. | Tested: Vibe advertises its built-ins whatever the filters say, and denies the file and shell ones. |
| Vibe's auto-compaction | Cannot be disabled (hard-wired in Vibe's runtime). Set a per-model threshold through `VIBE_MODELS` above the context window (Vibe clamps it to 24,000 tokens under the window), and resync if Vibe compacts anyway. | Vibe always installs automatic compaction. A top-level value does not reach models with their own. Tested. |
| Titles, summaries and compactions | A throwaway Vibe session in its own process, with no tools, deleted afterwards. Kept out of the chat's session by a request-kind header. | opencode sends every request kind with the chat's `x-opencode-session-id`, and `Model.small` never picks a model of this provider, so these requests always reach the provider. Run in the chat's session they would restart its process and drop its held calls (found in review). |

## Overview

The provider lets people use Mistral models in opencode through their installed Vibe. opencode runs `vibe-app-server`, talks to it over Vibe's JSON-RPC protocol on stdio, and serves its tools to it on a Unix socket.

As with the [Claude Agent provider](./claude-agent-provider.md), opencode's UX stays the same and Vibe is only the model runner. opencode keeps its tools, permissions, agents, history and compaction. Nothing from the user's Vibe setup loads: Vibe runs in a folder opencode owns.

## Goals and Non-Goals

Goals:

- Mistral models through a Mistral API key, and through the user's Mistral account sign-in once Mistral agrees.
- One history across models: switching between Vibe and other models works.
- opencode's tools and permission prompts only. No Vibe tool **runs**: Vibe still advertises its built-ins to the model, but denies them (see [Tools](#tools)).
- Parallel tool calls if Vibe dispatches a response's calls together (S3).

Non-goals:

- Vibe's TUI features: goals, scheduled loops, Vibebot, voice, worktrees, plan and review UI, session peers.
- Vibe's skills, agents, hooks, MCP servers and connectors.
- Vibe's sandbox. The socket serves tools only, never `sandbox/*`.
- Windows in v1.
- Calling Mistral's API directly. A direct provider can exist next to this one.

## Name and Login

### Name

Provider ID `mistral-vibe`, display name "Mistral Vibe". Confirm with Mistral before shipping under their product name (see [Open Questions](#open-questions)).

### Finding Vibe

- `OPENCODE_VIBE_PATH`, or `vibe-app-server` on `PATH` (named like `OPENCODE_CLAUDE_PATH`).
- `vibe-app-server` is a public script entry point **[verified: `pyproject.toml:177`]**.

### Login

Two methods, chosen in `/connect`:

- **API key.** opencode passes `MISTRAL_API_KEY` in the child environment, from `settings.apiKey` or from the user's shell. opencode sends `clientInfo.entrypoint` unset (`"unknown"`), which uses the API key path and never touches the account session **[verified: `vibe/app_server/_credential_selection.py:89-97`]**. A key the user saved with `vibe` in the system keyring is probably still found with a private `VIBE_HOME`, because the keyring service name is fixed (`ai.mistral.vibe`, `vibe/utils/keyring.py:21`) **[unverified: lookup order]** (S7). A key saved only in `~/.vibe/.env` is not found; the user enters it in `/connect` instead.
- **Mistral account.** Available only after Mistral agrees (Open Questions). Vibe uses the account sign-in only for the entrypoints `cli`, `programmatic` and `acp` **[verified: `_credential_selection.py:40`]**. A client with any other entrypoint never borrows the CLI session **[verified: `_credential_selection.py`, `cli_oidc=False` for non-CLI clients]**, which keeps the API key path safe from the account state. opencode then sends `entrypoint: "programmatic"`. `programmatic` gives the neutral prompt surface **[verified: `_surface_instructions.py:34`]** and no automatic titles **[verified: `_session_titler.py:47,59`]**. Tokens live in the system keyring under `ai.mistral.vibe.oidc` **[verified: `vibe/setup/auth/_oidc_credentials.py:19-20`]**, not in `VIBE_HOME`. The refresh lock is scoped to the OS user and keyring slot, "even when `VIBE_HOME` differs" **[verified: `_oidc_credentials.py`, `_cross_process_lock_path`]**, so a private home and the user's own `vibe` refresh the same tokens safely.
  - **How Vibe picks the method.** A persisted `auth_mechanism.json` in `VIBE_HOME` (`{"version":1,"mechanism":"oidc"|"api_key","source":"explicit"}`) wins over the flag. Without it, Vibe infers from stored keys and tokens, and only then falls back to `VIBE_CLI_OIDC_ENABLED` **[verified: `_auth_mechanism.py`, `resolve_cli_auth_mechanism`]**. A private home has no such file, so inference could pick `api_key` if an old API key sits in the keyring. So for account sign-in opencode writes that file itself into the private home with `mechanism: "oidc"`, and still sets `VIBE_CLI_OIDC_ENABLED=1`, because the OIDC config path requires the flag by default **[verified: `_oidc_config.py`, `require_flag=True`]**. Whether the runtime still needs the flag once a choice is persisted is **[unverified]** (S7).
  - **Status check.** The `initialize` response carries `cliAuthMechanism` for CLI entrypoints **[verified: `_connection_protocol.py`, `InitializeResponse`]**. The provider requires `oidc` there and fails with a clear message otherwise, instead of silently running on an API key.
  - With OIDC on, `MISTRAL_API_KEY` is refused **[verified: `_setup.py:150`]**, so the two methods never mix in one process.

Users sign in with `vibe` in their terminal. opencode never drives `setup/oidc-*` or `setup/store-credential`, and never reads the keyring itself. `setup/status` reports whether the chosen method works.

Never used: `platformCredentials/headers` (refused for other clients **[verified]**) and `vibebot/*` (a cloud bot that can start sessions and run tools on the machine **[verified]**).

## Architecture

```
opencode session
   │  llm.stream (one step per call)
   ▼
MistralVibeLanguageModel ─────────── per-session process manager
   │                                    │ listen on socket, spawn, idle stop, restart
   │                                    ▼
   │  stdio: JSON-RPC 2.0          vibe-app-server --agent-socket <sock>   (one per opencode session)
   ├──────────────────────────────►    │
   │   initialize / initialized        │ agent loop, model calls, retries
   │   session/start | session/resume  │
   │   turn/start | turn/steer | turn/interrupt
   │   ◄── history/*, turn/*, session/* notifications
   │   (no callback kinds declared: Vibe rejects approvals and questions itself)
   │                                    │
   │  Unix socket: one request per connection, Vibe connects to opencode
   └◄───────────────────────────────── │
        agent/initialize   (once, at process start: opencode's tools)
        tools/call         (connection held open until opencode has run the tool)
```

### Why the agent socket

The app-server has three ways to take tools from a client. Only one gives the model direct tools today:

| Route | Direct tools | Tool timeout | Notes |
|---|---|---|---|
| `clientToolDefinitions` in `initialize` | No: always `programmatic` **[verified: `_connection_protocol.py:63-68`, `_runtime.py:1310`, `_client_provided_tools.py:78`]** | Fixed 600 s **[verified: `_client_provided_tools.py:46`]** | Also needs a built-in plugin folder (`_runtime.py:1054-1080`). |
| Session MCP server (`agentConfig.mcpServers`) | **[unverified]**: decided in Vibe's Rust runtime, which is not in this repository | 60 s default, no per-session field **[verified: `protocol.py:355-373`, `vibe/core/config/models.py:296`]** | Fallback route (S13). |
| Agent socket (`--agent-socket`) | Yes: `modelAccess` per tool **[verified: `_agent_socket.py:49-55`]** | `toolTimeoutSeconds` **[verified: `_agent_socket.py:33,349-361`]** | Hidden and experimental **[verified: `_agent_socket.py:4-5`]**. Unix only. |

"Programmatic" means the model can call the tool only from code it runs in `run_typescript`. The model would then never emit an opencode tool call, many tool calls would share one `toolCallId`, programs are capped at 60 seconds (`_runtime.py:2359`), and another model could not continue that history. That rules out the first route.

The agent socket is experimental, but it is the path Vibe's own `vibe -p --agent-socket` uses: the CLI hands the path to `vibe-app-server --agent-socket PATH` **[verified: `_agent_socket.py:7-11`]**, and it has its own tests (`tests/app_server/test_agent_socket.py`). Without a sandbox, sessions run on the host as usual and the socket only adds tools **[verified: `docs/programmatic-mode.md:103-111`]**. The risks and the fallback are in [Protocol stability](#protocol-stability).

`vibe -p` itself is not used: it is one process per prompt and cannot hold a live session.

### Module layout

`packages/core/src/plugin/provider/mistral-vibe/`, mirroring `claude-agent/`:

| Path | Role |
|---|---|
| `index.ts`, `provider.ts`, `integration.ts`, `aisdk.ts`, `session-hooks.ts` | Plugin, provider and model list, `/connect`, the AI SDK hook, the session hooks (request kind, retry). |
| `vibe/rpc.ts` | JSON-RPC over the child's stdio: request IDs, notifications. |
| `vibe/socket.ts` | The Unix socket server: `agent/initialize`, `tools/call`, one request per connection. |
| `vibe/process.ts` | Socket folder, spawn, handshake, stop by PID. |
| `vibe/home.ts` | The private `VIBE_HOME`. |
| `vibe/env.ts` | The child environment (see [Vibe Settings](#vibe-settings)). |
| `vibe/probe.ts`, `vibe/status.ts` | Binary, minimum version, model list, and the status the connection shows. |
| `vibe/session.ts` | One opencode session to a process and a Vibe session: held calls, steers, resume, history sync, idle stop, utility sessions, deletion. |
| `language-model/mistral-vibe-language-model.ts`, `language-model/request-kind.ts` | The per-step model, and the header that keeps titles and summaries out of the chat's Vibe session. |
| `language-model/convert-vibe-stream.ts` | Notifications to opencode stream parts. |
| `tools/names.ts` | Model-facing tool names, including the ones renamed because Vibe reserves them. |

## Starting a Process

### 1. The socket

- opencode creates a folder with mode `0700` and listens on a Unix socket with mode `0600` inside it **[verified: required, `docs/programmatic-mode.md:190-192`]**, with `Bun.listen({ unix })`.
- A socket path is limited to 104 bytes on macOS and 108 on Linux **[verified: same]**. Use a short path such as `<tmpdir>/ocv-<8 hex>/s`, not the data folder.
- The socket must be listening before Vibe starts: `vibe-app-server` connects and runs `agent/initialize` during startup, before it reads stdio **[verified: `stdio.py:189-190, 220, 241-247`]**.

### 2. The child

```
vibe-app-server --agent-socket <sock>
```

with the environment from [Vibe Settings](#vibe-settings). `--agent-socket` and `--multiplex` exclude each other **[verified: `stdio.py:109-118`]**.

### 3. `agent/initialize` on the socket

Vibe sends `{"protocolVersion": 2, "vibeVersion": str}` and must get an answer within 60 seconds **[verified: `docs/programmatic-mode.md:203, 208-209`]**. opencode answers:

```json
{
  "protocolVersion": 2,
  "tools": [
    {
      "namespace": "opencode",
      "name": "read",
      "description": "...",
      "inputSchema": { "type": "object", "properties": {} },
      "outputSchema": null,
      "modelAccess": "direct"
    }
  ],
  "toolTimeoutSeconds": 86400
}
```

- No `workspace` or `python`, so Vibe serves no sandbox and runs on the host **[verified: `_agent_socket.py:448-451`]**.
- No `instructions`: opencode's instructions go in the system prompt (see [What the Model Sees](#what-the-model-sees)).
- `toolTimeoutSeconds` is long so that permission prompts, `task` subagents and long shell commands never hit Vibe's limit; opencode's own tool timeouts apply instead. It must be positive and finite **[verified: `_agent_socket.py:260`]**. Whether Vibe caps it anywhere else is **[unverified]** (S3).
- The namespace cannot be `vibe` or `ui`, nor the name of an MCP server, and each `namespace.name` is declared once **[verified: `docs/programmatic-mode.md:215-217`]**. A tool Vibe cannot offer fails the handshake **[verified: `_agent_socket.py:431-432`]**.
- The answer must be protocol version 2 **[verified: `_agent_socket.py:425-429`]**. The probe refuses Vibe versions whose handshake does not match.

The socket's tools are offered to every session of the process; no plugin folder is needed **[verified: `_runtime.py:1171-1175`]**. They are fixed for the life of the process, so a changed tool list restarts it.

If the handshake fails, every session open fails with the reason **[verified: `_runtime.py:1162-1163`]**. The provider shows it as a provider error.

### 4. `initialize` on stdio

```json
{
  "clientInfo": { "name": "opencode", "version": "<opencode version>" },
  "capabilities": { "callbackKinds": [] }
}
```

- No `clientTools`, `agentPlugins` or `clientToolDefinitions`: the tools come from the socket.
- `clientInfo.entrypoint` is left out for API keys and is `"programmatic"` for account sign-in.
- `account` is left out. Vibe then stamps no owner and lists nothing under `session/list interrupted: true` **[verified: `docs/reference/app-server-protocol.md:385-398`]**. opencode already knows which sessions it was running.
- `callbackKinds` is left empty. A callback of a kind the client did not declare is rejected, and a rejected question fails only that tool call, not the Vibe turn **[verified: `server.py:2946-2951`; `docs/reference/app-server-protocol.md`, callbacks section]**. With `auto-approve` Vibe should not ask at all, so this is only a safety net. It removes the provider's own refusal code (see [Approvals](#approvals)).
- `initialize` runs once per connection **[verified: `server.py:2499`]**.
- The response carries `serverInfo.version` for the version check, and `cliAuthMechanism` for CLI entrypoints (see [Login](#login)).
- Never advertised: `idleSessionRelease` (Vibe would drop idle sessions on its own), `resumeLeftTurns`, `sessionStates`, `sessionSpawn`, `sessionPeers`, `agentWorktrees`, `agentProjects`. Each adds Vibe tools or behaviour opencode does not want.

Then `initialized` **with `"params": {}`**: every JSON-RPC notification must carry `params`, and a bare one makes the server exit **[tested; `protocol.py`, `Notification.params` is required]**. Then `session/start` or `session/resume` (see [Sessions](#sessions)).

The stdio lines can be long (the first snapshot alone was over 64 KB), so the reader must not use a fixed 64 KB line limit **[tested: Python's default broke]**.

## What the Model Sees

### System prompt and instructions

- `agentConfig.systemPrompt` replaces Vibe's product prompt or the agent's prompt. Vibe's core guidance still comes first, then project context and AGENTS.md **[verified: `protocol.py:471-473`]**.
- opencode puts its agent prompt and instruction sources there, minus date and environment, which Vibe writes itself. A blank prompt is rejected, so the provider always sends text **[verified: `protocol.py:486-492`]**.
- `include_project_context = false` stops Vibe adding project context and AGENTS.md **[verified: `vibe/core/config/vibe_schema.py:1501`; effect per `docs/programmatic-mode.md:219-223`]**, so the model does not see AGENTS.md twice.
- Vibe also adds AGENTS.md files from directories its own `read_file` reads **[verified: `docs/programmatic-mode.md:146-154`]**. That path is never taken, because Vibe's file tools are off.
- Changing the system prompt mid-session: `session/settings/update` exists **[verified: method list]**; whether it takes `systemPrompt` is **[unverified]** (S5). Otherwise restart the process and resume.

### Tools

- opencode declares each tool on the socket with `modelAccess: "direct"`, so the model calls it like any other tool and the history looks the same whichever model wrote it.
- When the model calls one, Vibe opens a new connection to the socket and sends `tools/call {callbackId, name, input, toolCallId, caller}`. `name` is `opencode.<tool>`, `toolCallId` is the model's ID for the call, and `callbackId` is unique to the call **[verified: `docs/programmatic-mode.md:206, 245-251`]**. opencode answers on the same connection with `{output?, annotations?, error?}`.
- The connection stays open until opencode answers. That is the "held" call in [Steps](#steps). Concurrent calls use concurrent connections, and opencode answers them independently **[verified: `docs/programmatic-mode.md:194-197`]**.
- **Two internal paths.** By default (`experimental_local_runtime_session_api = true`) the app-server declares the socket's tools in `AgentConfig.tools` with `model_access` mapped from the tool's exposure, and the runtime asks for each call with a `client_tool` callback that the app-server answers (`_tool_bridge.py:110-130`). With `VIBE_EXPERIMENTAL_LOCAL_RUNTIME_SESSION_API=false` it uses the older direct path. `direct` survives both mappings **[verified in code, not run]**, and each callback runs as its own task, so Vibe does not serialise calls itself **[verified: `_tool_bridge.py:274`]**. Whether the model emits several calls in one response is still S3. The provider pins neither path, and both behaved identically in tests (S15); the tests keep running both.
- **A call left open by a dead process is answered `interrupted` and never rerun**: "a tool never runs twice" **[verified: `_tool_bridge.py` module docstring]**. After a crash or opencode restart, the resumed session therefore sees an `interrupted` error for each call opencode never answered; see [Recovery](#recovery).
- If Vibe closes a connection before the answer, it no longer waits for it **[verified: `_agent_socket.py:76-79`]**. opencode treats that as a cancel: it stops the tool and its permission prompt and records it as cancelled.
- An `error`, a malformed reply, a lost connection or no reply within `toolTimeoutSeconds` are each a tool error the model reads, and the Vibe turn goes on **[verified: `docs/programmatic-mode.md:247-251`]**. **The error is a field of the result, not a JSON-RPC error:** `{"result": {"error": {"message": str, "code": str | null}}}` **[verified: `_agent_socket.py:60`; tested]**. A JSON-RPC error reply (for example `code: -32000`) is a malformed reply, and the model then sees a confusing validation message about the socket instead of the tool's own text **[tested, S19]**. After an error the model may call the tool again.
- `annotations` stay with Vibe's session; the model does not see them **[verified: `_client_provided_tools.py:122-125`]**.
- `caller` names a subagent when a Vibe subagent made the call **[verified]**. Subagents are off, so a call whose `caller.parentSessionId` is set is answered with an error and logged.
- The socket never answers with error code `-32002`: that aborts the run **[verified: `docs/programmatic-mode.md:259-263`]**.
- A call for a tool opencode no longer offers is answered with an error the model reads, and never reaches opencode's tool runner.

#### Vibe's own tools cannot be hidden

Tested: whatever the filters say, the model is told it has `search_tool_functions`, `run_typescript`, `read_file`, `write_file`, `edit`, `bash` and `skill`, next to `opencode.*`, and sees five Vibe skills (`vibe:create-plugin`, `vibe:import`, `vibe:skill-creator`, `vibe:vibe`, `vibe:worktree`). Four ways to hide them were tried, each in a fresh process, and none worked: `agentConfig.disabledTools: ["re:.*"]`, `agentConfig.enabledTools: ["opencode.*"]`, `VIBE_ENABLED_TOOLS`, and an agent profile marking each tool `permission = "never"`. The filters only remove Vibe's older tools (`todo`, `cron`, `unified_harness_scratchpad`, `task`, `web_*`, `ask_user_question`). The rest come from Vibe's Rust runtime, which denies a built-in when no matching tool is enabled but still advertises it (`_rust_tool_modes`, `_runtime.py:3449-3500`). Nothing in the code or the tests offers a switch. `disabled_plugins` and `disabled_skills` do not remove the five built-in skills either; `disabled_skills: ["*"]` does remove user-level skills, such as the ones in `~/.agents/skills`.

What happens when the model tries them **[tested]**:

- `bash` and `read_file`: refused, the model reads "denied by approval policy", nothing runs. The model often then answers "I cannot", wasting a model call.
- `run_typescript`: runs, but the sandbox has no `Deno`, no process and no filesystem API, and `tools.file_system.bash` and `tools.file_system.read_file` are denied inside it. It cannot bypass opencode's permission system.
- opencode's `direct` tools are **not** reachable from `run_typescript` (its `tools` object only holds Vibe's own `file_system` and `self`), so the model can never batch opencode tools inside a program.
- `search_tool_functions` shows up as effect entries titled "Searching for relevant tools", with `toolCallId` starting `tool-discovery-`.

So the design is:

1. **Tell the model.** The system prompt says that only tools named `opencode.*` work here, and that `bash`, `read_file`, `write_file`, `edit`, `run_typescript`, `skill` and `search_tool_functions` are disabled and always fail. With a plain realistic prompt and with that line, the model chose `opencode.read` directly both times, so the line is a safeguard, not a necessity **[tested on one small task; not measured on long coding sessions]** (S16).
2. **Ignore Vibe's own effects.** Effect entries whose title is not `opencode.<tool>` never become opencode tool-call parts, and never end a step.
3. **Abort if a Vibe built-in ever succeeds.** An effect whose title is `file_system.*` or `bash` and whose state is a success (not a denial) means Vibe's deny layer did not hold. The provider interrupts the Vibe turn and fails the step with an error, because opencode's permission system would have been bypassed. The tested 3.2.0 denies them, so this should never fire; it is one comparison, and it fails loudly on a Vibe update that changes the rule.
4. **Still turn off what can be turned off,** to save tokens and calls: `agentConfig.disabledTools: ["re:.*"]` (hides `todo`, `cron`, scratchpad, `task`, web tools, `ask_user_question`), plus `enable_subagents`, `enable_background_processes`, `enable_mcp` and `enable_connectors` off (see [Vibe Settings](#vibe-settings)). `enabledTools: []` would not help: an empty list means no filter **[verified: `_provided_tools.py:487`]**.
5. **Count the cost.** Vibe's prompt and the schemas of its built-ins add about 4,500 tokens to every request **[tested]**. It is part of the "Vibe's core guidance stays in front" limitation.

Failing at session start when Vibe offers anything but `opencode.*` is not an option: it would always fail. `runtime/read` does list tools, but only Vibe's older catalogue (`read_file`, `bash`, `todo`, `task`, and so on), not what the model is actually offered, so it cannot be used as a check either **[tested]**.

### Approvals

- Socket tools go through Vibe's approval path like its own tools **[verified: `app-server-protocol.md:240`]**.
- Sessions use `agentConfig.approvalPolicy: "auto-approve"` **[verified: field `protocol.py:459`]**, so Vibe should never ask. opencode's permission system runs inside opencode's tools. **[tested]** With this policy and no declared callback kinds, no `callback/call` arrived in the run that checked for one (the tool-listing run, which tried `bash` and `read_file`), and `opencode.*` calls carried `approvalSource: "bypass"` in their result metadata. Vibe's built-ins were still denied ("denied by approval policy"); whether that denial comes from the undeclared callback kinds, the empty tool list, or both was not isolated. See [Tools](#tools).
- opencode declares no callback kinds, so any approval or question Vibe opens is rejected by Vibe itself and never sent. A rejected question fails only that tool call, not the Vibe turn **[verified: `server.py:2946-2951`; `docs/reference/app-server-protocol.md`, callbacks section]**. Rejections are logged from Vibe's `warning` notifications **[unverified: that they surface]** (S4).
- Never used: `session/pendingCallbacks/*` and `session/pendingCallback/answer` They list and answer callbacks across sessions for Vibe's own apps.
- A Vibe turn left with open callbacks after a restart is ended with `interruptLeftTurn` (see [Recovery](#recovery)), which closes them **[verified: `app-server-protocol.md`, `interruptLeftTurn` section]**.

## Vibe Settings

### Private home

`VIBE_HOME=<opencode data dir>/mistral-vibe/home` **[verified: `vibe/utils/vibe_home.py:12`]**. With it:

- The user's `config.toml`, `hooks.toml`, tools, agents, prompts, skills, MCP servers, trusted folders and session history are not read. Hooks and user tools are read from `VIBE_HOME` whenever the user source is on **[verified: `vibe/core/config/harness_files/_harness_manager.py:194-202`]**, and the user source is always on for `vibe-app-server` **[verified: `stdio.py:190-197`]**, so the private home is the only way to keep them out.
- No folder is trusted, so project `.vibe/` config is skipped **[verified: trust rules, `configuration.md:75-80`]**. The provider never calls `workspace/trust/*`.
- Vibe's sessions for opencode do not show up in the user's `vibe --continue` or session list.

The user's shell environment is filtered too: every inherited `VIBE_*` variable and `MISTRAL_API_KEY` are removed, then the provider sets its own.

**[tested]** The private home keeps Vibe's session files out of the user's own: they were written to `<home>/logs/session/`. But user-level skill folders outside `VIBE_HOME`, such as `~/.agents/skills`, **are** discovered: a session's `runtime/read` listed 7 of the user's own skills next to the 5 built-in ones. `VIBE_DISABLED_SKILLS=["*"]` removes the user's and leaves the built-in five. With `include_project_context` off the model was only told about the built-in five.

A project `AGENTS.md` in the working folder is ignored with `include_project_context` off **[tested: the model answered UNKNOWN to a fact only that file held]**.

Cleaning up the private home needs `chmod -R u+w` first, because Vibe writes read-only plugin cache files into it **[tested]**.

### Environment values

`VIBE_*` variables map to config fields, with `__` for nesting **[verified: `vibe/core/config/layers/environment.py:19-26`]**. They rank above the (empty) user layer and below session options, the agent and policy layers and admin config **[verified: `configuration.md:41-50`]**.

| Variable | Value | Why |
|---|---|---|
| `VIBE_HOME` | private folder | See above. |
| `VIBE_ENABLE_TELEMETRY` | `false` | No usage telemetry. |
| `VIBE_ENABLE_MCP`, `VIBE_ENABLE_CONNECTORS` | `false` | No Vibe MCP servers or connectors. |
| `VIBE_ENABLE_SUBAGENTS`, `VIBE_ENABLE_BACKGROUND_PROCESSES` | `false` | opencode runs subagents and shells. |
| `VIBE_INCLUDE_PROJECT_CONTEXT` | `false` | opencode sends AGENTS.md itself. |
| `VIBE_DISABLED_SKILLS` | `["*"]` | Removes the user's skills from `~/.agents/skills` and similar. **[tested]** It does **not** remove the five built-in `vibe:*` skills, and neither do `disabled_plugins` or an explicit name list, which matches the changelog's "stays on". The CLI's own skill (`vibe-cli:cli`) never loads, because opencode does not pass `--cli-plugins` **[verified: `stdio.py`]**. |
| `VIBE_SESSION_LOGGING__GENERATE_TITLES` | `false` | opencode names sessions. |
| `VIBE_OUTPUT_LIMIT_RETRIES` | `0` | Vibe would otherwise discard an answer cut at the output cap and ask again, after opencode already streamed it **[verified: `docs/programmatic-mode.md:84`]**. |
| `VIBE_AUTO_WORKTREE`, `VIBE_ENABLE_PR_MONITORING` | `false` | No worktrees or PR watching. |
| `VIBE_ENABLE_UPDATE_CHECKS`, `VIBE_ENABLE_AUTO_UPDATE`, `VIBE_ENABLE_NOTIFICATIONS`, `VIBE_KEEP_AWAKE` | `false` | No side effects outside the session. |
| `VIBE_CLI_OIDC_ENABLED` | `1` only for account sign-in | See [Login](#login). |
| `MISTRAL_API_KEY` | only for API key login | See [Login](#login). |

All field names are **[verified: `vibe_schema.py`]**. **[tested, S8]** With `VIBE_STRICT_CONFIG=1`, `config/effective/read` reported every value above as set, including the JSON list `["*"]`, `VIBE_API_TIMEOUT=123`, `VIBE_API_STREAM_IDLE_TIMEOUT=77`, `VIBE_AGENT_MAX_OUTPUT_TOKENS=4321` and `VIBE_SESSION_LOGGING__GENERATE_TITLES=false`, with no warnings. Whether the timeouts change what goes over the wire was not measured. With `VIBE_STRICT_CONFIG=1` in tests, an unknown key fails at once **[verified: `configuration.md:224-228`]**.

### Session options

`session/start` carries **[verified: `protocol.py:441-570`]**:

- `agentConfig`: `cwd`, `systemPrompt`, `approvalPolicy: "auto-approve"`, `disabledTools: ["re:.*"]`, `headless: true` (no scheduled loops or goals **[verified: `_unified_harness_backend_adapter.py:3269`, `_runtime.py:2432`]**), `trustWorkspace: false`.
- `model`, `reasoningEffort`, `sessionOnly: true`.
- `title`: opencode's title, so Vibe never names it.

### opencode config mapping

| opencode | Vibe | Status |
|---|---|---|
| model | `session/start.model`, an ID or alias from Vibe's list | verified field |
| effort / variant | `session/start.reasoningEffort` (`off` … `max`, or a level the model lists) | verified field |
| `settings.apiKey` | `MISTRAL_API_KEY` | verified |
| `settings.headerTimeout` | `VIBE_API_TIMEOUT` | tested: reaches the effective config; wire effect not measured |
| `settings.chunkTimeout` | `VIBE_API_STREAM_IDLE_TIMEOUT` | tested: reaches the effective config; wire effect not measured |
| max output tokens | `VIBE_AGENT_MAX_OUTPUT_TOKENS` | tested: reaches the effective config; wire effect not measured |
| `settings.baseURL` | a `providers` entry for `mistral` with `api_base` (union-merged by name, `vibe_schema.py:939`) | unverified: whether a JSON list works through the environment (S8) |
| `headers`, `body` | none found | unsupported in v1 |

A model's settings override the provider's. A change of tools, system prompt, key or output limit restarts the process; the session resumes in the new one. A change of **model or effort does not**: it is `config/model/write {sessionId, modelAlias, reasoningEffort, sessionOnly: true}` on the live session **[tested, S19]**, which keeps the history (the new model still knew the code word). `session/resume` and `session/fork` take no `model` field and reject it (`invalid_params`, "Extra inputs are not permitted"), so a resumed session runs the model it last had and the provider writes the model after resuming.

## Sessions

- First message of an opencode session: start the process, `session/start` with the options above.
- Later messages: `turn/start` or `turn/steer` on the live session (see [Steps](#steps)).
- After the process stopped (idle, settings or tools changed, crash): `session/resume {sessionId, interruptLeftTurn: true}` **[verified: `protocol.py:625-640`]**.
- `clientUserMessageId` on `turn/start` is opencode's user message ID, and **[tested]** it becomes the user entry's ID (`ocmsg_AAA` came back as `history/entryAdded` with that exact `id`). The provider does not send it, since an edit resyncs rather than truncating (see [History and Switching Models](#history-and-switching-models)). Vibe also sends it with the model request as metadata **[verified: `_unified_harness_backend_adapter.py:17375, 22386-22395`]**; it is an opaque ID, not content. Assistant, reasoning and effect entries get Vibe-made IDs.
- A second `session/start` on a connection **replaces** the first session **[tested]**. One process, one live session.
- Deleting an opencode session **[tested]**: if its process is running, `session/delete {sessionId}` (instant, the files are gone); if not, start a process with the same home and call `storage/sessions/delete {sessionIds}` (0.7 s, answers `removed`/`kept`). Do **not** call `session/stop` first: the process then stops answering requests, so `session/stop` is only the last call before closing stdin. Then stop the process and remove the socket folder.

## Steps

opencode runs each step as one `llm.stream` call that continues from reloaded history (AGENTS.md). Vibe runs a whole Vibe turn on its own. The adapter keeps one state per session:

| State | Meaning |
|---|---|
| idle | No Vibe turn is running. |
| streaming | A Vibe turn runs and the model is producing output. |
| held | A Vibe turn runs, with open `tools/call` connections opencode has not answered. The opencode step has ended with `tool-calls`. |

### One llm.stream call

1. **Compare.** Work out what in opencode's history Vibe has not seen (see [History](#history-and-switching-models)).
2. **If held:**
   - If the new history starts with results for exactly the held calls, answer each held connection with its result. Then send any user messages that follow them with `turn/steer {expectedTurnId}`. `turn/steer` does not accept `injected` **[verified: `protocol.py:4206-4214`]**.
   - Otherwise (edit, undo, another model answered meanwhile), answer every held call with an error (`superseded`), send `turn/interrupt {expectedTurnId}`, wait for `turn/completed`, then continue as idle.
3. **If idle:** resync if needed, then `turn/start` with the new user message.
4. **Read** notifications and socket calls, and emit stream parts until the step ends.

### When a step ends

- `turn/completed`: finish reason from the Vibe turn (`stop`, `length`, error). State becomes idle.
- The model's response is complete and every opencode tool call in it has arrived on the socket: finish reason `tool-calls`, state becomes held.

**[tested, S3]** The sequence for one model response that makes two tool calls, from the recorded fixture (`s3-barrier`), with times in seconds:

```
10.92  history/entryUpdated   reasoning   -> completed
10.92  history/entryAdded     effect opencode.lookup  (toolCallId A, in_progress)
10.92  history/entryAdded     effect opencode.lookup  (toolCallId B, in_progress)
10.92  session/statsUpdated   modelCalls=1, promptTokens=4475, completionTokens=58
10.94  socket tools/call      toolCallId A
10.94  socket tools/call      toolCallId B
```

So the rule needs no timing: when the effect entries of a response appear, they appear **together with the usage update that closes the model call**, before any `tools/call`. The adapter counts the effects titled `opencode.<tool>` in that batch and waits for exactly that many `tools/call` requests, matching each to its effect by `toolCallId`. Then it ends the step with `tool-calls`. A response with a message and no opencode effects ends the Vibe turn (`turn/completed`) instead. A call that is refused (a Vibe subagent's call, or a tool opencode no longer offers) is answered with an error and removed from the expected count, so the batch does not wait for a call that will never become a tool call.

Parallel calls therefore work: both arrived 10 ms apart on separate connections, with different `toolCallId`s, and opencode may answer in any order (answering the second one 4 s before the first worked, and the model's next response used both values). Vibe does not serialise them. The next model call starts only after **all** calls of the response are answered, not as each one is answered.

An entry with `outcome: discarded` **[verified: `models.py:909-912`]** ends the step with an error. Output limit retries are off, so this should be rare; S2 lists the other causes.

### Steers and `userSeen`

`userSeen` counts the user messages Vibe has received. Both `turn/start` and `turn/steer` advance it and save it. A steer that did not would make the next message look like missing history and replace the Vibe session with a checkpoint (found in review; opencode steers by default).

### Held calls nobody will answer

opencode may stop without calling `llm.stream` again: the user interrupts, switches model, or the session goes idle. The provider uses the same signal as the Claude provider: when opencode stops running the session while calls are held, it answers them with an error, sends `turn/interrupt`, and starts the idle timer.

### Interrupts and steers

**[tested]** With a `tools/call` held open:

- `turn/interrupt {sessionId, expectedTurnId}` was accepted at once, and `turn/completed` with status `interrupted` followed within 60 ms. **Vibe closes its side of the held socket connection** (the reader saw EOF while the writer was still open), so "Vibe closed the connection" is a reliable cancel signal for the held call. The effect entry completed with `state.reason: "client interrupt"`. Answering the closed connection afterwards did no harm. The session then took a normal new turn ("pong").
- `turn/steer {sessionId, expectedTurnId, message}` was accepted. It added a user entry with `source: turn_steer`; after the held call was answered, the final answer followed the steered instruction ("…STEERED").

The partial reply stays in Vibe's session. If opencode saved a different partial reply, the next step resyncs.

## History and Switching Models

opencode's history is the source of truth. Vibe's session is a cache that must match it before every Vibe turn.

- **Checkpoint.** When Vibe has not seen part of the history (first message after another model, or after a resync without a match), it gets that part as one `<conversation-checkpoint>` block, as in the Claude provider, through `session/context/inject {sessionId, input, asMessage}` **[verified: `protocol.py:4234-4240`]**. **[tested]** With either `asMessage: false` or `true` the model then knew the injected fact (it answered "KIWI") and **no model call is made**; the response is `{"entries": []}` for `false` and a `context-…` entry for `true`. Use `false`. Then `turn/start` sends the user message.
  - Not `turn/start {injected: true}`: **[tested]** it works (the model knew the fact afterwards, and no user entry is shown) but it **runs a model call and produces an assistant reply**, which costs tokens and adds an assistant entry opencode has to discard.
  - A checkpoint is read by the model like any other text. In an early test the wording "the code word is X… acknowledge nothing" was treated by Mistral as a prompt-injection attempt and refused. Ordinary factual wording ("earlier the user said their favourite fruit is fig") worked. Keep the checkpoint factual and neutral.
- **Edit, undo, revert (resync, not `session/rewind`).** opencode's history is authoritative, so an edit, an undo or a revert changes only the prompt. The provider remembers `userSeen`, the number of user messages Vibe has answered, and a step continues that Vibe session only while `userSeen === userCount - 1`: after a normal turn the next prompt adds one user message on top of the ones Vibe answered, while an edit replaces one and adds none **[verified: `vibe/session.ts:370`]**. When the equality fails the step resyncs: a new Vibe session starts, the abandoned ID joins `replaced` (deleted with the opencode session), and the surviving history is injected as one `<conversation-checkpoint>` through `session/context/inject` **[verified: `vibe/session.ts:506-546,822-846`]**. `session/rewind` exists in the protocol (S6) and is never called, and `restoreFiles` never applies because opencode owns file changes. **[tested, live]** Reverting the third of three turns and resending an edited third turn started a new Vibe session whose checkpoint held exactly the first two turns (`The user said: …ALPHA-1…`, `The assistant replied: one`, `…BETA-2…`, `…two`); the model then answered `ALPHA-1, BETA-2, GAMMA-3` — both checkpointed codewords plus the edited one — and knew nothing of the abandoned instruction. Editing the only message leaves nothing to inject, so the new session starts empty.
  - A resync costs a new session but not the prompt cache: the call after the edit reported 39,168 of 39,301 prompt tokens cached. The checkpoint restates the earlier turns as text — user messages, assistant replies, tool calls and fitted tool output — never as commands **[verified: `vibe/session.ts:822-846`]**.
- **System prompt change.** `session/settings/update` accepts only `maxTurns` and `maxTokens` **[verified: `protocol.py:2130-2139`]**, so it cannot change the prompt. **[tested]** `session/resume` with a different `agentConfig.systemPrompt` **does** apply it: a session started with "end every answer with ALPHA" answered "…BETA" after resume with the BETA prompt, with its history intact. So a changed prompt (agent switch, instruction change) is a process restart plus resume, as already planned.
- **Context hook.** Plugins that change history through the `context` hook are handled the same way as an edit.

### Vibe's automatic compaction

**Why it cannot be switched off [verified, Vibe source].** The protocol has a `RustDisabledCompactionPolicy`, but `_runtime.py:2342` always builds the session with `RustAutomaticCompactionPolicy()`. No setting reaches it. The threshold is the only lever, and Vibe clamps it. So opencode's control here is detection, not prevention: the `compacted` flag is saved in the session's stored state, survives a restart, and makes the next message start a new Vibe session from opencode's history (the old one goes into `replaced`). `userSeen` is no longer overloaded with -1.

Vibe always installs automatic compaction (`RustAutomaticCompactionPolicy()`, `_runtime.py:2342`) **[verified]**. If Vibe compacts on its own, its view silently drifts from opencode's.

- A model's own `auto_compact_threshold` from the catalog wins over a top-level value **[verified: `configuration.md:154-163`; tested]**: with `VIBE_AUTO_COMPACT_THRESHOLD=5000000` Mistral Large 4 kept its own 400,000 and only models without one (Medium 3.5) took it. So the provider sets the threshold per model with `VIBE_MODELS`, a JSON list **[tested]**: `[{"name":"mistral-large-4-0","alias":"mistral-large-4-0","provider":"mistral","auto_compact_threshold":5000000}]` raised Large 4's threshold in `config/effective/read`, and `session/context/read` then reported `compactionThreshold: 1024576` for a `contextWindow` of 1,048,576. Vibe **clamps** the value to 24,000 tokens under the window, so Vibe's own compaction can still fire, but only at 98% of the window, far later than opencode's. The provider writes one entry for every model in Vibe's list (see [Models](#models)).
- If Vibe compacts anyway, the provider marks the Vibe session as diverged and resyncs before the next Vibe turn: a new Vibe session with opencode's history as a checkpoint. **[tested, S17]** Automatic compaction arrives as a `checkpoint` entry with `kind: "compaction"`, not as `session/compacted` (a `session/compacted` notification is treated the same way); see [Failure paths](#failure-paths).
- Ask Mistral for an off switch (Open Questions). Not blocking.

opencode compacts as it does for other models. Its compaction request carries the chat's session ID, so it runs in a throwaway Vibe session in a second process (see [Titles, Summaries and Compactions](#titles-summaries-and-compactions)).

## Running Vibe

### Processes

- One `vibe-app-server --agent-socket` per opencode session, started on the session's first message. The provider records its PID and never stops Vibe processes by name, because names match the user's own Vibe sessions (Vibe's AGENTS.md says the same).
- **Pool.** The number of live processes is bounded, not the time one may idle. `MAX_PROCESSES` (6, about 1.2 GB at about 195 MB each; `OPENCODE_VIBE_MAX_PROCESSES`) counts the processes of idle and active sessions and the warm one. A session that needs a process when the pool is full makes the idle session used longest ago give up its own (its Vibe session stays saved and resumes in a new process at its next step). A session with a step queued or running, or holding calls, is never stopped for room, even when that leaves the pool over its limit. An idle session still loses its process after `IDLE_MS` (30 minutes; `OPENCODE_VIBE_IDLE_MINUTES`), never while calls are held and never while a step is queued or running (same rule as Claude, plus the step count: `idle()` can set the timer just before a queued step starts).
- **Warm processes.** Up to two run with no session, one per kind: chat tools (started ahead of a step by `prewarm`) and no tools (left by a title or summary, see [Titles, Summaries and Compactions](#titles-summaries-and-compactions)). A title never takes or stops the chat one, and the reverse. Each stops after `WARM_MS` (3 minutes) unused, or when the pool needs room. A caller takes one only when it was started with the same tools, key and timeouts (the fingerprint without the system prompt, which `session/start` takes later); a mismatched one is left alone. `prewarm` copies the settings of the latest chat step that offered tools, without its output limit (fitted to that step's context and not part of the key), so it does nothing before a first step in a run of opencode. It runs when a root session is created with a Vibe model or selects one (`session.created`, `session.model.selected`; never for a subagent), without holding up other sessions' events, only when the session has no process, no matching process is warm or being started, and the pool has room: a guess never stops a session's process. The pool counts processes being started and those running a title or summary. A step that arrives while one is starting waits for it. This hides the 3.5 to 4 s of starting the process; `session/start` (1.8 to 2.5 s) and the first model output (about 1.8 s) still follow.
- Restart when the tool list, system prompt or settings change.
- On stop: close stdin (a write to a child that already exited must not crash opencode, so the stdin stream has an error listener). SIGTERM ends the input the same way **[verified: `stdio.py:208`, `end_on_sigterm=True`]**. Kill the recorded PID if it is still running after a grace period, then remove the socket folder.
- On opencode exit: the same for every process.
- **[tested, S14]** Cost per process on 3.2.0 (4-core Linux VPS): about **250 MB** resident (the process tree has 2 processes), about **0.1 s** of CPU per 20 s while idle. Cold start: 4.3 s from spawn to `initialize`, 2.5 s for `session/start`, 1.7 s to the first model output, so **about 8 s** before the first token of a session's first message. Five started at once were all ready in 10 s. This is why the idle timer matters: a session that resumes within 5 minutes skips that 8 s. Memory is acceptable for a handful of active sessions; at dozens it adds up, and the fallback is a shorter idle stop, not multiplex (the socket rules that out).
- A cold start can be hidden by starting the process while the user is still typing, for example when a session with this provider is opened. Not in v1.

### Recovery

- A crash ends that session's process. The next message starts a new process and resumes with `session/resume {interruptLeftTurn: true}`, so Vibe does not continue a Vibe turn whose tool calls nobody will answer and does not ask its questions again **[verified: `app-server-protocol.md`, `interruptLeftTurn` section; `protocol.py:625-640`]**.
- opencode restarting has the same effect: its children die with it, and the next message resumes with `interruptLeftTurn`.
- **The next `llm.stream` may hold tool results instead of a message.** A crash, an opencode restart, a plugin reload or a changed launch fingerprint leaves opencode's history ending in results for calls Vibe no longer holds (Vibe answers its side `interrupted`, never reruns it). The provider then starts a **new** Vibe session, puts the whole history, results included, in as one checkpoint, and sends "Continue the task from where the conversation above left off." as the user message. The old session goes into `replaced`. A history ending on neither a message nor results (a restart's recovery, a retry after a failed step) takes the same route instead of failing with "needs a user message".
- **Usage totals are saved** next to `userSeen`. Vibe's totals carry on across `session/resume` (S18: 4,452 before the restart, 8,971 after), so a step's usage is the difference from the totals saved at the end of the previous step. A fresh Vibe session resets them.
- Vibe also has `interruptUnrecoverableLeftTurn`, which ends a left turn only when Vibe already recovered it too often. It is not used: `interruptLeftTurn` wins when both are set, and opencode always wants the stronger one.
- Also left unused: `turn/retry` (re-runs a failed or interrupted Vibe turn; opencode retries by calling `llm.stream` again), `session/leftTurns/*` and `session/turnsInFlight/*` (Vibe's own cross-process recovery, which needs an `account` that opencode never sends).
- Even with `interruptLeftTurn`, a tool call that was open when the process died may already have run its side effects, and Vibe tells the model so ("it may have run; it was not run again", `_tool_bridge.py`). opencode records such a call as interrupted, never as completed.

### Streaming and event conversion

Notifications per session carry a monotonic `eventId` **[verified]**: `session/snapshot`, `session/updated`, `session/compacted`, `history/entryAdded`, `history/entryUpdated`, `turn/started`, `turn/completed`, `turn/queueUpdated`, `session/statsUpdated` **[verified: `events.py:741-765`]**.

- Ignore IDs at or below the watermark; a gap triggers `session/read` **[verified: reducer rules]**.
- Text deltas come from patches on `/content/0/text` and `/text` **[verified: `events.py:177`]**. Message entries become text parts, reasoning entries become reasoning parts, effect entries for `opencode.*` become tool-call parts.
- `PublicSessionState.retrying` means Vibe is retrying a model call. opencode does not retry this provider.

**[tested, S2]** Shapes from the recorded fixtures (`s1`, `s3-barrier`):

- **Text and reasoning.** `history/entryAdded` creates a `reasoning` entry (`id: reasoning-<uuid>-0`, `generationStatus: in_progress`) and later an assistant `message` entry (`id: assistant-<uuid>`, `source: "harness"`). Text then arrives as `history/entryUpdated` with a JSON patch whose useful op is `{"op":"append","path":"/text","value":"…"}` for reasoning and `{"op":"append","path":"/content/0/text","value":"…"}` for messages. Other ops in the same patch only touch `/updatedAt`, `/createdAt` and `/generationStatus`. Completion is `{"op":"replace","path":"/generationStatus","value":"completed"}`.
- **Tool calls.** An `effect` entry (`title: "opencode.lookup"`, `toolCallId` = the model's call ID, `state: {status: "running", outputText: ""}`). When the socket answer lands, a patch adds `/state/output` (`{type: "success", content: [{type: "text", text}], structured_content, _meta}`), `/state/status: "completed"` and `/generationStatus: "completed"`. An interrupted call gets `/state/reason: "client interrupt"` instead. Vibe-internal effects have other titles (`file_system.bash`, `Searching for relevant tools` with `toolCallId` starting `tool-discovery-`) and are ignored.
- **User messages.** A `message` entry with `role: "user"` and `source: "turn_start"` or `"turn_steer"`. `turn/start` answers at once with the turn (`status: "in_progress"`).
- **Finish.** `turn/completed` carries the turn with `status` (`completed`, `interrupted`, `failed`), `stopReason`, `error`, `retryable`. There is no per-step finish reason: opencode derives `tool-calls` itself (see [When a step ends](#when-a-step-ends)).
- **Event IDs.** Each numbered notification has `params.eventId`, increasing by one. `runtime/updated` is the exception and carries none.
- **Failure paths** were forced with a fake chat API and recorded: see [Failure paths](#failure-paths).

### Retries, timeouts and limits

What opencode controls and what Vibe keeps **[verified in Vibe's source, S28 for the wire effect]**:

- **Timeouts.** opencode's `headerTimeout` (default 300 s) and `chunkTimeout` (default 900 s) wrap opencode's own fetch, which Vibe's requests never use, so they did nothing here. The provider reads them with `Provider.timeouts(options)` and passes them as `VIBE_API_TIMEOUT` (first output) and `VIBE_API_STREAM_IDLE_TIMEOUT` (silence between chunks), in whole seconds, rounded up. `false` becomes 86,400 s because Vibe cannot switch a timeout off (its stream idle value 0 means "use `api_timeout`"). A changed timeout restarts the process, as an environment value must. Vibe's own defaults are 720 s and 300 s, so without this a reasoning model stalled 5 minutes and was retried. The provider's `headerTimeout` default is **180 s** (`HEADER_TIMEOUT_MS`), not opencode's 300 s: a stalled call is retried by Vibe, and the stalls measured (15 to 75 s, unrelated to prompt size) cost less when the first wait ends early, but 60 s was too short: a high-effort reasoning step on ~100k tokens of context failed both tries. A `headerTimeout` in the provider's settings replaces it. `chunkTimeout` keeps opencode's 900 s. Setting a long `headerTimeout` is the way to give a slow reasoning model more time.
- **Retries.** Vibe retries a timed-out, rate-limited or dropped call itself (`turn/retrying`, S17), and opencode's retry is off for this provider. The timeouts above are how opencode bounds how long one attempt can take. The retry count has no setting in Vibe's config schema, so it cannot be changed.
- **Output limit.** `VIBE_AGENT_MAX_OUTPUT_TOKENS` is fixed at process start. It is **not** part of the restart fingerprint: opencode shrinks the limit as the context fills, and restarting an 8-second process and replacing its session on every change would cost far more than it saves. The value in force is the one the process started with, until the next launch.
- **Turn length.** A Vibe turn stops after `max_turns` model calls, default 1,000 (`_runtime.py:2170`). `agentConfig.maxTurns` (and `maxPrice`, `maxSessionTokens`) exist on `session/start`, but what the provider sees when Vibe hits them is untested, so they are not set yet.

### Errors and usage

- A failed Vibe turn carries a `PublicError` with a `code`; `usage_limit` means the account has no credit **[verified]**; **[tested, S17]** an HTTP 402 actually arrives as `model_billing_denied`, so map both codes. Map to opencode's provider errors and show once. **[tested]** A wrong API key failed the turn with `code: "invalid_api_key"`, `details.httpStatus: 401`, `details.reason: "http_unauthorized"`, `retryable: false` and the message "Invalid API key (from env var MISTRAL_API_KEY). Please check your API key and try again.". Map it to opencode's authentication error.
- **[tested]** With no usable credential (pinned `oidc` and nobody signed in) `session/start` itself fails with the JSON-RPC error `code: "unauthorized"`, `data: {provider: "mistral", env_key: "MISTRAL_API_KEY"}` and the message "Missing MISTRAL_API_KEY environment variable for mistral provider". The message is misleading for account sign-in; map the code, not the text, and say "not signed in" for the account method.
- A failed socket handshake fails every session open (see [Starting a Process](#starting-a-process)). Show the reason once.
- **Usage [tested].** `session/statsUpdated` carries running totals for the session: `modelCalls`, `sessionPromptTokens`, `sessionCompletionTokens`, `sessionCachedTokens`, `contextTokens`, and the last Vibe turn's `lastTurnPromptTokens`, `lastTurnCompletionTokens`, `lastTurnCachedTokens`. `modelCalls` and the tokens update in the same event that closes a model call (the one that also carries the effect entries). So per-step usage is the **difference between two consecutive stats events**: in the fixture, the first response used 4,475 prompt and 58 completion tokens, and the second 4,543 and 42 (`sessionPromptTokens` 4,475 then 9,018). `contextTokens` is the size of the last request, so it is opencode's context-size input. Cached tokens are reported too (in the `s1` fixture, 4,096 of the second response's 4,501 prompt tokens), so opencode can show cache reads.
- **Cost [tested].** The stats price fields (`inputPricePerMillion`, `outputPricePerMillion`) were `0.0` for an API-key session even though the catalog lists prices (Large 4: $0.7 in, $2.1 out, $0.07 cached; Medium 3.5: $1.5 in, $7.5 out). So opencode must take prices from `config/effective/read` (`models.<id>.input_price`, `output_price`, `cached_input_price`) or models.dev, not from the stats. A custom base URL shows $0.
- Context size per model comes from Vibe's model list.

### Failure paths

**[tested, S17]** Forced with a fake OpenAI-style chat API; the recordings are test fixtures.

- **Retries (`retrying`).** `turn/retrying` notifications arrive, and `PublicSessionState.retrying` carries `{turnId, category, detail, retryAt, retryAttempt}`. Seen: HTTP 503 (`server_error`, two retries then success), HTTP 429 with `retry-after` (`rate_limited`), a connection cut mid-stream (`connection`, `RemoteProtocolError`, six retries then success). opencode does nothing: Vibe retries by itself and the Vibe turn then completes.
- **A retried model call resets the text.** After a mid-stream failure Vibe sends `{"op":"replace","path":"/content/0/text","value":""}` on the same assistant entry and streams the next attempt into it. opencode cannot take back text it already streamed, so the converter closes the abandoned part and opens a new part (`<id>~1`, `~2`, ...) for the new attempt. Without this the answer would contain every failed attempt joined together. The abandoned attempt stays visible as its own part.
- **`discarded` outcomes** appear as a patch `{"op":"replace","path":"/outcome","value":{"type":"discarded","cause":...}}` on the assistant entry. Seen: `retry` (with `VIBE_OUTPUT_LIMIT_RETRIES=1` and a `length` finish: the discarded answer's text had already streamed and a second assistant entry followed; the provider sets the limit to 0, so this should not occur) and `interrupt` (on `turn/interrupt` while streaming; the turn ends `interrupted`). `steer` on a streaming turn discarded nothing: the answer was committed and Vibe started the steered continuation. A failed turn (`failure`) is reported by `turn/completed` with the error. The converter only closes the entry's part; it does not turn a discard into an error, because the Vibe turn still finishes on its own.
- **Automatic compaction** is **not** announced by `session/compacted`. It is a `history/entryAdded` of `type: "checkpoint"`, `kind: "compaction"`, `message: "Compacting context"`, `details: {trigger: "automatic", attempt: 1}`, later patched to "Context compacted" with `details.summaryLength`. The Vibe session then holds a summary where opencode has the whole history, so the converter flags it, the session manager sets a `compacted` flag **at once and saves it** (so an opencode restart before the Vibe turn ends cannot forget it), and the next message starts a new Vibe session with opencode's history as a checkpoint (see [History and Switching Models](#history-and-switching-models)). With `VIBE_MODELS` thresholds the provider sets, Vibe's compaction should be rare, but this is how it shows. Vibe raised a threshold below half the window to half the window in this test (`autoCompactThreshold` 40,000 reported as 50,000). A compaction that cannot fit fails the turn with `compaction_replacement_too_large`.
- **No credit (HTTP 402).** The turn fails with `code: "model_billing_denied"`, `details.httpStatus: 402`, on both the generic and the `mistral` backend. Vibe's own clients treat `model_billing_denied` and `usage_limit` as the same "no credit left" condition (`vibe/acp/exceptions.py`, `_USAGE_LIMIT_CODES`), so the provider maps both. A real Mistral 402 body was not tested.
- **Not forced:** `rejected` and `skipped` discard causes (they need hooks, which are off).

### Protocol stability

The agent socket is hidden and "may change or go away without notice" **[verified: `_agent_socket.py:4-5`, `docs/programmatic-mode.md:95-96`]**. To keep that manageable:

- The probe accepts any Vibe at or above the minimum, **3.2.0** (the version this spec was read and tested against), and checks the socket's `protocolVersion` (2) at every start. Pinning matters beyond the socket: Vibe's own prompt text sits in front of opencode's and changes between releases. The tested maximum in `contract.json` is not enforced by the probe yet; a release above it is checked by `scripts/vibe-check.sh` before `testedMax` moves.
- The range and the socket protocol live in `packages/core/src/plugin/provider/mistral-vibe/contract.json`, which `contract.test.ts` holds the code to. `scripts/vibe-check.sh` compares the newest GitHub release with it: it diffs only the watched files ([`watch`](../../packages/core/src/plugin/provider/mistral-vibe/contract.json)), and `scripts/vibe-canary.py` starts that release the way `vibe/process.ts` does, declares opencode's tool names, and checks the calls that follow. Bump `testedMax` only after the canary passes; the fixtures may stay recorded at an older tag, since 3.2.1 changed nothing on the wire that they replay.
- CI runs the fixture tests against the newest tested Vibe, and a scheduled job runs them against Vibe's latest release so a break shows up before users hit it.
- Fallback, in order: the session MCP route (not tested; S1 passed, so it was not needed); the `initialize` route once Mistral accepts `modelAccess` there. Ask Mistral which route they intend third-party clients to use (Open Questions).

## Models

- **[tested]** The list comes from `config/read {}` on a probe process, **before any session exists**, and is saved so opencode shows models at startup without running Vibe. `config.models` is a list of `{name, alias, displayName, maxContextLength, autoCompactThreshold, thinkingLevels, supportsImages, thinking, imageDelivery, source}`. With the API key it listed (at least; the recorded print was cut off after the third) Mistral Large 4 (`mistral-large-4-0`, 1,048,576 tokens, levels low/medium/high), Mistral Medium 3.5 (262,144, levels off/high) and GLM 5.3 (Mistral Hosted, 1,048,576, levels low/high/max, no images). Reasoning levels map to `session/start.reasoningEffort`.
- Prices are **not** in `config/read`; they are in `config/effective/read` after a session starts (`models` is then a dict keyed by alias). Use models.dev prices until a session has run.
- Names change between the two calls: Medium 3.5 was `mistral-medium-latest` in `config/read` and `mistral-medium-3.5` in the session config. So match models by `displayName` and keep every ID ever seen.
- Keep every ID ever listed; mark replaced ones deprecated, as the Claude provider does.
- The catalog stores Vibe's `name` next to the alias (`vibeName`), and the `VIBE_MODELS` entry uses it. `name` and alias can differ (`mistral-vibe-cli-latest` and `mistral-medium-3.5` in the spike data). Whether a partial `VIBE_MODELS` entry keeps a model's thinking levels, image flag and prices was only tested for Large 4. **[untested]** for Medium 3.5; check it.
- Refresh on `/connect`, on login change, and when a new process starts.
- Never call `config/model/write`; always pass `sessionOnly: true`.
- **The thinking level comes from the catalog, and the provider sends none unless a variant is picked.** Every `config/models` entry carries an explicit `thinking` (observed `high` for all six on 3.2.0), so a session started with just a model runs at that level. Vibe 3.2.1 changed what an *omitted* level means for a narrowed set (`thinkingLevels` such as off/high or low/high/max): it now starts on `high` where 3.2.0 started on the lowest. That change does not reach these models, because their level is set. Measured on 3.2.0 through `config/effective/read`: model only → `high`, model with `reasoningEffort: "low"` → `low`, with `high` → `high`; the canary asserts the same on 3.2.1. If a future catalog drops `thinking`, the narrowed default is still `high`, so only a catalog default of another level would change behaviour, and the canary's `the catalog's thinking level survives session/start` check would fail first.

## Titles, Summaries and Compactions

- opencode sends every request kind (`primary`, `title`, `context`, `generate`, `compaction`) with the chat's `x-opencode-session-id` (`session/model-request.ts`). A `model.request` hook (`session-hooks.ts`) copies the kind into `x-opencode-mistral-vibe-kind`. Only `primary` runs in the chat's Vibe session. Every other kind, and any request with no session ID, goes to `sessions.utility()`.
- `Model.small(providerID)` only looks at the families `gpt-luna`, `gemini-flash-lite`, `gemini-flash` and `claude-haiku`, so it never picks a Mistral Vibe model. A title therefore runs on the chat's own model unless the title agent names another. Do not rely on a "small model" for this provider.
- `utility()` uses a **second process** with no tools (the warm one when it has none and matches, else a new one), runs `session/start`, injects earlier messages as a checkpoint, runs one `turn/start` with the last user message (or "Continue the task from where the conversation above left off." when the prompt ends on something else), streams the answer, then calls `session/delete`. **[tested, S11]** It cannot share the chat's process: a second `session/start` on one connection replaces the first session. **[tested, S34]** After `session/delete`, the same process starts a new session in 0.2 s (the first took 1.7 s). So a process that ended its turn and deleted its session stays warm for `WARM_MS` and serves the next title, summary or compaction without the ~5 s start; one that failed or was interrupted is stopped. The first utility request after a quiet period still pays the start.
- It never touches the chat's process, held calls or `userSeen`. A test runs a title between a held call and its result, and the chat step still completes.
- Not tested against real Vibe yet.

## Web Search

Vibe's `web_fetch` and `web_search` are hidden by the tool filter (they are among the older tools it removes). An optional websearch provider could run a separate process with only those tools enabled. Not in v1.

## Shipping

- Built into core like Claude Agent. Vibe is not bundled; users install it (`uv tool install mistral-vibe` or the official script).
- Skipped where opencode cannot start local programs, and on Windows.
- No SDK dependency.
- Flag `mistral_vibe` in `packages/schema/src/config/flag.ts`, read with `Flag.enabled("mistral_vibe")`, removed when phase 3 is done.
- Registered before the fallback for unknown providers.

## Testing

- A fake `vibe-app-server` that replays recorded sessions on stdio and makes the recorded socket calls, including `agent/initialize`, against opencode's real socket server. The real client code runs; only the child is faked.
- Fixtures recorded in the spike, with secrets stripped.
- Matrix: handshake (good, wrong protocol version, refused tool); plain reply; one tool call; parallel calls; a call held past 10 minutes; Vibe closing a held connection; interrupt while streaming; interrupt while held; steer while held; model switch while held; edit then regenerate; model switch back and forth; Vibe auto-compaction firing; `discarded` outcome; process crash mid Vibe turn; opencode restart mid Vibe turn (the resumed session gets `interrupted` for the unanswered calls, and nothing reruns); idle stop and resume; tool list change; session deletion (attached, and from a fresh process); usage limit error and wrong API key; Vibe rejecting an approval or question; the model trying `bash`, `read_file` and `run_typescript` (denied, ignored, step goes on); a Vibe built-in that **succeeds** (the provider must abort the step); Vibe's `Searching for relevant tools` effects (ignored); both internal tool paths (S15); account sign-in reporting `cliAuthMechanism: oidc`, and an API key never silently using the account session.
- Run from `packages/core`.

## Limitations

- Vibe must be installed on the same machine. No hosted opencode or remote workspaces.
- macOS and Linux only.
- Relies on an experimental Vibe interface; a Vibe update can break the provider until it is adapted.
- One Vibe process per active session.
- Vibe's core guidance stays in front of opencode's prompt.
- Vibe's own built-in tools (`bash`, `read_file`, `write_file`, `edit`, `run_typescript`, `skill`, `search_tool_functions`) and five Vibe skills stay advertised to the model, and Vibe denies them. The model may waste a call trying one.
- Vibe's prompt and built-in tool schemas cost about 4,500 tokens per request.
- About 8 s cold start for a session's first message, then a Vibe process of about 250 MB per active session.
- Account sign-in only after Mistral agrees, and it is **untested** (no signed-in account was available).
- Sampling parameters, custom headers and request body are not supported.
- `http.request` and `http.response` hooks never run.

## Not Supported From Vibe

Goals, scheduled loops, Vibebot and cloud sessions, session peers and `start_session`, voice and narration, review and hunk approve or revert, worktrees, the sandbox, Vibe skills, agents, hooks, plugins, MCP servers and connectors, Claude project import.

## Phased Plan

| Phase | Scope | Exit criterion |
|---|---|---|
| 0. Spike | Socket handshake with one direct tool, stdio session, private home, recorded fixtures. | **Done for API keys** (S1–S6, S8–S11, S14, S15, S16, S18). Still to do: S7 (account sign-in), S17. Mistral asked about naming, entrypoint and the socket's future. |
| 1. Minimal | Socket server, process manager, rpc, probe, `/connect` with API key, streaming, tools, steps and held calls, interrupt, recovery. | Chat and tool use work end to end. **Built behind the `mistral_vibe` flag** in `packages/core/src/plugin/provider/mistral-vibe/` (rpc, socket, process, env, home, probe, status, session manager, stream converter, language model, provider, integration, plugin). Unit tests against recorded fixtures and a fake `vibe-app-server`, and runs against the real Vibe 3.2.0 and a real model (tool call, held call, result, follow-up). Live runs since then covered history resync (a resync, not `session/rewind`), interrupts, the throwaway session and process recovery. Not yet: tool-list change test, orphaned-results path, a tested version range in CI. |
| 2. Correctness | History sync, compaction guard, usage and cost, errors, settings mapping, account sign-in if approved. | Switching models and undo behave like other providers. |
| 3. Hardening | Parallel tools (verified to work), deletion, tested version range, scheduled check against Vibe's latest release, flag removal. | Test matrix passes in CI. |
| 4. Extras | Websearch, setup guidance in the app. | Optional. |

## Spike Checklist

Run on 2026-12-02 with Vibe 3.2.0 and a Mistral API key (see [Spike Results](#spike-results)). **Tested** means observed. "Source only" means read, not run. The spike harness is not part of this repository. The recordings the tests replay are in `packages/core/test/plugin/provider/mistral-vibe/fixtures/` (`s1`, `s3-barrier`, `s17-*`, `s18a`, `s18b`).

| ID | Question | Result | Open part |
|---|---|---|---|
| S1 | Does `vibe-app-server --agent-socket` start against an opencode socket with one direct tool, and does a stdio session offer it to the model as a direct tool? | **Tested: yes.** The model called `opencode.lookup` as a plain function; the answer reached it; exit 0 on stdin close. | Other internal path (S15). |
| S2 | Exact entries and patches; per-call usage; `discarded` causes. | **Tested.** Shapes in [Streaming and event conversion](#streaming-and-event-conversion); per-step usage is the difference between stats events. | `discarded`, `retrying` and `session/compacted` never appeared; force them (S17). |
| S3 | Parallel calls; out-of-order answers; a long hold. | **Tested: yes, yes, yes.** Two calls 10 ms apart; reverse-order answers worked; a call held 660 s survived with `toolTimeoutSeconds: 86400`. | Holds longer than 11 minutes were not tried. |
| S4 | Can Vibe's built-in tools be hidden, do user skills load, are callbacks rejected cleanly? | **Tested: built-ins cannot be hidden, only denied** (four filter routes tried). User skills are discovered; `["*"]` removes them but not the five built-in ones. No `callback/call` arrived. | Whether denial comes from "no callback kinds", from the empty tool list, or both. Behaviour on long coding tasks (S16). |
| S5 | Can the system prompt change mid-session? Is `AGENTS.md` ignored? | **Tested.** `session/settings/update` takes only `maxTurns` and `maxTokens`; `session/resume` with a new `systemPrompt` applies it; `AGENTS.md` ignored with `include_project_context` off. | None. |
| S6 | Does `clientUserMessageId` become the entry ID? Rewind? Inject? | **Tested: yes.** Rewind truncates and adds a marker; `session/context/inject` reaches the model with no model call; `turn/start {injected: true}` works but costs a model call. | Fork (`session/fork`) was not tested. Rewind is unused: an edit resyncs the session instead (see [History and Switching Models](#history-and-switching-models)). |
| S7 | Login with a private `VIBE_HOME`. | **Partly tested.** API key works; `programmatic` reports `cliAuthMechanism: api_key`; a pinned `oidc` reports `oidc` and fails with `unauthorized` when nobody is signed in; no `auth_mechanism.json` is written by Vibe for an API key. | **Not tested: real account sign-in, a keyring-saved key found by a private home, whether the OIDC flag is still needed with a pinned file, the user's own `vibe` refreshing shared tokens.** Needs a machine with a signed-in account. |
| S8 | Do the `VIBE_*` values take effect? | **Tested: yes**, JSON lists included (`["*"]`, `VIBE_MODELS`). | `providers` list for `settings.baseURL` not tried. |
| S9 | Can tools change without restarting? | **No.** Tools are fixed at process start. | None. |
| S10 | PTY or signals needed? | **No.** Stdin close ends the server with exit 0. | SIGTERM not tried. |
| S11 | Can a throwaway session run in the same process? | **Tested: no.** A second `session/start` replaces the first. | Use a second process (opencode's small model never picks this provider, see [Titles, Summaries and Compactions](#titles-summaries-and-compactions)). |
| S12 | What else does `programmatic` change? | Source only; see [Login](#login). | None. |
| S13 | MCP fallback. | Not needed; S1 passed. | None. |
| S14 | Cost of one process per session. | **Tested.** ~250 MB, ~0.1 s CPU per 20 s idle, ~8 s cold start to first output. | Ten or more concurrent sessions. |
| S15 | Both internal tool paths. | **Tested: identical** (S1, S3, interrupt, steer, tool list, event ordering). One run showed a 43 s gap before the next model call, against about 7 s elsewhere; nothing differed on Vibe's side, so it is treated as model latency. | The `interrupted`-after-crash behaviour (S18) on each path. |
| S16 | How often does the model pick a denied Vibe built-in instead of an `opencode.*` tool on a realistic coding task, with and without the system-prompt line? | **Tested** (2026-12-02): 3 small Python tasks (fix a failing test, add a function with tests, rename across files) x 3 repeats x 2 prompts, with real `opencode` tools (read, glob, grep, edit_file, shell) in a throwaway project. All 18 runs finished and their tests passed. **Plain prompt:** 9 of 9 runs tried Vibe built-ins, 59 attempts in total (6.6 per run; worst run 20), against 113 `opencode.*` calls. **With the "only opencode.* works" line:** 9 of 9 runs still tried one, 13 attempts (1.4 per run; worst 4), against 104 `opencode.*` calls. Every `file_system.*` and `skill.read` attempt came back `failed` and nothing ran. The attempts were mostly `bash` and `edit` (the model's habit names), then `write_file` and `read_file`. **`self.sleep` was offered and ran** (`completed`) twice in one plain run. | The line cuts the noise by about 80% but does not remove it, so it is needed, and so are the other safeguards. Not measured: longer tasks, other languages, the cost in tokens of each denied call. |
| S17 | Force the paths the spikes did not hit: `discarded` outcome, `retrying`, `session/compacted`, `usage_limit`. | **Tested** (2026-12-02, fixtures `s17-*`). The injector is a local fake of an OpenAI-style chat API that Vibe is pointed at through `VIBE_PROVIDERS` and `VIBE_MODELS` (a custom provider and model), so no Mistral call is made. See [Failure paths](#failure-paths). | `usage_limit` itself (see below), HTTP failures of Mistral's real API. |
| S18 | Crash and restart: does a resumed session see `interrupted` for the calls nobody answered, and does nothing rerun? | **Tested: yes** (2026-12-02, default path). SIGKILL mid held call, then `session/resume {interruptLeftTurn: true}` in a new process on the same home: the `opencode.lookup` effect came back `status: "cancelled"`, `reason: "Interrupted after the app server restarted"` (not `completed`); the tool was **not rerun** (no `tools/call` on the new socket); no callback or turn was left open; a follow-up message completed and the model reported the lookup as interrupted. Recordings: `fixtures/s18a.jsonl`, `fixtures/s18b.jsonl`. | The effect state is `cancelled`, not an `interrupted` status: map it to opencode's interrupted tool state. Not rerun on `VIBE_EXPERIMENTAL_LOCAL_RUNTIME_SESSION_API=false`. |
| S19 | Models other than Large 4. | **Tested: all five listed models** (Large 4, Medium 3.5 `mistral-medium-latest`, GLM 5.3 `zai-glm-5-3` and `-flash`, `deepseek-v4-1-flash-1017`) completed a held tool call and used its result. Cold session to answer 8 to 16 s. | Image input, long outputs. |
| S20 | Interrupt while streaming (no held call). | **Tested.** `turn/interrupt` after about 80 characters: `turn/completed: interrupted` in 3.4 s, the partial text stayed, and the next turn ("pong") worked. | The 3.4 s is longer than the 60 ms with a held call. |
| S21 | Tool error reply; very large tool result; image results. | **Tested.** An error reply is a result field (see [Tools](#tools)). **Large results:** Vibe saves a result of about 15,000 characters or more (4,000 tokens at 4 characters; 15,000 passed whole, 15,500 was cut) to a file and shows the model a 8,997-character excerpt (start and end) with instructions to read the file with `read_file` or `jq`, which are denied. The limit is a constant in Vibe (`_LARGE_OUTPUT_MAX_TOKENS = 4_000`, `_LARGE_OUTPUT_VISIBLE_TOKENS = 2_000`, `_runtime.py:206`), not configurable. The model then loops: results of 30 to 90 KB made it try `read_file`, `jq` and `bash` and call the opencode tool again, up to four at once, for up to 43 model calls and over 300 s without finishing. 1.2 MB and 5 MB results were also cut to the excerpt and the model still found the end marker in it. **Images:** a socket result has no image type; an MCP-style image block, a `{content: [image]}` object and a data URL all reach the model as base64 text, and the model decoded the pixels with `run_typescript` (85 to 100 s, 38k to 58k prompt tokens) to name the colour. | Whether the 4,000-token limit counts tokens or characters exactly (the boundary is between 15,000 and 15,500 characters); results of a different kind (JSON with long fields). |
| S22 | `reasoningEffort`. | **Tested.** `low`, `medium`, `high` accepted on Large 4, reasoning length grew with the level (56, 174, 266 characters). `max` (not in the model's list) fails the turn with `backend_error`, HTTP 400, API code 3051, "reasoning_effort max is not supported". | Map only the levels a model lists. |
| S23 | Model switch in a session; resume with another model. | **Tested.** Live `config/model/write` and the same after `session/resume` both worked, history kept. `model` on resume is rejected. | None. |
| S24 | SIGTERM. | **Tested.** A SIGTERM to the process ended it in 2.0 s with exit code 143 (not 0). Closing stdin ends it with 0, so stdin stays the normal stop. | None. |
| S25 | `session/fork`. | **Tested.** Takes `sourceSessionId` (not `sessionId`), returns a new attached session with `sourceSessionId`. | Not used by v1. |
| S26 | Ten sessions at once. | **Tested on a 4-core, 8 GB VPS.** Ten processes were all ready in 17 to 18 s, about 1.95 GB resident in total (about 195 MB each), and a real call worked with all ten up. | More than ten, and a loaded machine. |
| S18b | S18 on the other internal path. | **Tested** with `VIBE_EXPERIMENTAL_LOCAL_RUNTIME_SESSION_API=false`: same result as the default path (`cancelled`, "Interrupted after the app server restarted", nothing rerun). | None. |
| S28 | Wire effect of the timeout and max-token settings. | **Tested** against the fake API of S17. `VIBE_AGENT_MAX_OUTPUT_TOKENS=4321` puts `max_tokens: 4321` in the request body (absent by default). `VIBE_API_TIMEOUT=3` with a response that never started: Vibe gave up and retried 4.1 s later (`turn/retrying`, category `timed_out`, detail `StreamStalledError`). `VIBE_API_STREAM_IDLE_TIMEOUT=2` with a stream that stalls after its first chunk: retried 2.7 s later, same category, and the text was reset (see [Failure paths](#failure-paths)). | None. |
| S29 | `settings.baseURL`. | **Tested.** A `providers` entry named `mistral` in `VIBE_PROVIDERS` redirects the built-in Mistral models to the new URL (the request arrived at `<api_base>/v1/chat/completions` and the turn completed). **A partial entry replaces the built-in one, it is not merged**: with only `name` and `api_base`, `config/effective/read` showed `backend: "generic"` and an empty `api_key_env_var`, the request had no Authorization header, and the path was `/chat/completions`. A full entry works and sends the key as a Bearer token. The provider must copy the whole built-in entry and change only `api_base`: `{"name":"mistral","api_base":<url>,"api_key_env_var":"MISTRAL_API_KEY","browser_auth_base_url":"https://console.mistral.ai","browser_auth_api_base_url":"https://console.mistral.ai/api","browser_auth_allow_origin_rewrite":false,"preserve_api_base":false,"api_style":"openai","backend":"mistral","reasoning_field_name":"reasoning_content","emits_finish_reason":true,"tool_result_images":null,"project_id":"","region":"","extra_headers":{},"credential_command":[]}` (read from `config/effective/read` on 3.2.0). The user's key goes to that URL, as with any custom base URL. | Check the entry against each Vibe release; it can gain fields. |
| S30 | Images in a user message. | **Tested.** `turn/start` takes `{"type":"image","attachment":{"source":{"kind":"inline","data":<base64>},"alias":str,"mimeType":str}}`. A 512x512 PNG (left red, right blue) was read correctly by Large 4 and Medium 3.5 (about 400 prompt tokens for the image), also through the provider. A `file` source works only inside the session's workspace; elsewhere `invalid_params` "Image file is outside the workspace or session attachments". Invalid base64: `invalid_params`. **A model without image input (GLM 5.3)** gets the image described by an extra model call and the user message becomes `<image alias="...">description</image>` text: it worked, but cost about 14,000 more prompt tokens and 63 s. (Solid 48x48 images were misread by every model, so they say nothing about vision.) | opencode already lists such models as text-only, so it does not offer them images. |
| S31 | Is `load_skill` (the rename of `skill`) accepted as a direct tool name? | **Tested** (2026-12-03, Vibe 3.2.0). `load_skill`, `edit_file` and `shell` are accepted at `session/start`; `skill` is rejected ("The 'skill' tool is built in; set builtins.skills to false to declare one") and `edit` ("conflicts with a built-in tool"). | A turn in which the model calls `opencode.load_skill`. |
| S32 | Can one `--multiplex` process serve several sessions with tools declared over stdio (`initialize` `clientTools` + `clientToolDefinitions`)? | **Tested: not usable.** Channels isolate and a second session starts in 0.2 s, but stdio client tools need a declared Agent Plugin and are `programmatic` only (no `modelAccess`), so the model never saw the tool and made no call. | None. |
| S33 | Multiplex with a channel `open` frame (`{runId, agentSocket, config, credentials}`), one agent socket per session (the `vibe run-server` route). | **Tested twice: works.** Direct tools per channel, no cross-talk, a per-channel API key with none in the process environment, 2nd and 3rd session in 0.3 to 0.9 s, `session/resume` of a closed channel's session on a new channel in 0.5 s, about 40 MB per extra session (183 to 191 MB for one, 260 to 268 MB after turns with three). The socket must serve a sandbox: a deny-all one fails `session/start` ("Sandbox could not run the tool helper"), because Vibe installs and runs its Python tool helper through `sandbox/execute`. Needs very long request lines (the helper is one line) and a private temp dir. Not adopted: the provider keeps one process per session (see [Processes](#processes): the pool and the warm process). | Timeouts and output limits per channel (env today), more than 4 channels, long concurrent turns, compaction in a shared process, protocol changes (hidden, experimental). |
| S34 | Can a no-tools process run `session/start`, `session/delete`, then `session/start` again? | **Tested.** The first start took 1.7 s, the second 0.2 s, with a new session id and the process alive. | A real model turn between the two. |
| S27 | Not run. | Hold over 11 minutes, macOS, Vibe versions other than 3.2.0, more than 10 sessions. | Open. |

## Open Questions

- Does Mistral permit opencode driving Vibe, under the Vibe name?
- May opencode identify as the `programmatic` entrypoint to use the account sign-in? Until they say yes, only API keys.
- Which route does Mistral intend for third-party client tools: the agent socket, or `modelAccess` on `initialize`? Will the socket stay available while that is decided?
- Would Mistral add an off switch for automatic compaction, and a way to hide Vibe's built-in tools from the model? Neither blocks the provider; both would save tokens and wasted calls.
- How stable is the app-server protocol? Its docs say the dispatcher "still contain[s] coupling" (`app-server-protocol.md:7`).
- Is a direct Mistral API provider (no Vibe) also wanted, as the simpler path for API key users?
