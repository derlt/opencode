# Mistral Vibe Provider

Lets people use Mistral models in opencode through their installed Vibe. opencode runs `vibe-app-server`, talks to it over JSON-RPC on stdio, and serves its own tools to it on a Unix socket. Vibe only runs the model: opencode keeps its tools, permissions, agents, history and compaction. The provider is behind the `mistral_vibe` flag, in `packages/core/src/plugin/provider/mistral-vibe/`.

This document records why it works this way, and the Vibe behaviour that the source here does not show. A **Vibe turn** runs from a user message until Vibe's agent loop goes idle, and can span many opencode steps.

## Tools

opencode declares its tools on Vibe's **agent socket** (`--agent-socket`) as `modelAccess: "direct"`. It is the only route that gives the model direct tools and a configurable tool timeout. `clientToolDefinitions` on `initialize` only offers tools to code the model runs in `run_typescript`, which would leave no tool call that another model could continue. The socket is hidden and experimental in Vibe, so it can change without notice (see [Versions](#versions)).

- Tools are fixed when the process starts, so a changed tool list restarts it.
- `toolTimeoutSeconds` is a day: permission prompts, subagents and long shell commands must not hit Vibe's limit.
- A `tools/call` connection stays open until opencode answers. If Vibe closes it first, the call is cancelled.
- A tool error is a field of the result (`{"result": {"error": {...}}}`). A JSON-RPC error reply reads to the model as a broken socket.
- Never reply with error code `-32002`: it aborts the run.
- After a crash Vibe marks unanswered calls interrupted and never reruns them. The tool may already have had side effects.
- Vibe reserves some tool names, including `edit`, `bash` and `skill`; `tools/names.ts` renames those.

### Vibe's own tools cannot be hidden

No filter removes `bash`, `read_file`, `write_file`, `edit`, `run_typescript`, `skill`, `search_tool_functions` or the five built-in skills. Vibe denies the file and shell tools, and `run_typescript` has no file or process access and cannot reach opencode's tools. So the provider:

- tells the model in the system prompt that only `opencode.*` tools work, which cuts most of the wasted calls but not all;
- ignores Vibe's own effects;
- fails the step if a Vibe file or shell tool ever **succeeds**, because opencode's permissions would have been bypassed;
- turns off what can be turned off (`disabledTools: ["re:.*"]`, subagents, background processes, MCP, connectors).

Vibe's prompt and built-in schemas add about 4,500 tokens to every request, and its core guidance stays in front of opencode's prompt.

### Results

- At about 16,000 characters Vibe swaps a result for an excerpt and tells the model to read a file with tools that are denied, and the model loops. It counts the result as JSON, so a line break is two characters and a color code six. The provider cuts results over 15,000 such characters itself and asks for a narrower call.
- A tool result cannot carry an image: it arrives as base64 text or not at all. opencode's core moves media into a user message after the result, and the provider **steers that message in before answering the held calls**, so Vibe has it at the next model call.

## Login

- **API key.** Passed as `MISTRAL_API_KEY`. opencode sends no `clientInfo.entrypoint`, so Vibe never touches an account session. A key saved only in `~/.vibe/.env` is not seen, because of the private home.
- **Mistral account.** Device-code sign-in (`setup/oidc-start`, `setup/oidc-poll`), which works on a headless machine. Vibe lends account sign-in only to its own entrypoints, so for this method opencode identifies as `programmatic`. **Mistral has not agreed to this.** Approving a code with a real account and running a model on it are untested.

For account sign-in opencode pins `mechanism: "oidc"` in the private home's `auth_mechanism.json`, because Vibe would otherwise prefer a stored API key, and it refuses to run unless `initialize` reports `cliAuthMechanism: "oidc"`. Vibe reports a missing sign-in as a missing API key; the provider rewords it.

Vibe keeps the tokens, in the system keyring or else a file in the private home. opencode stores only a marker. With a keyring the tokens are shared with the user's own `vibe`: signing in replaces that sign-in, and disconnecting in opencode does not sign out. The account's default organization and workspace are used.

## Vibe Settings

`VIBE_HOME` is a private folder under opencode's data directory. It is the only way to keep out the user's Vibe config, hooks, tools, trusted folders and session history. Vibe writes read-only files there, so removing it needs `chmod -R u+w` first.

### Environment values

`vibe/env.ts` drops every inherited `VIBE_*` variable and `MISTRAL_API_KEY`, then turns off whatever opencode does itself or that acts outside the session. Two settings are not obvious:

- `VIBE_DISABLED_SKILLS=["*"]`: skills outside `VIBE_HOME`, such as `~/.agents/skills`, are otherwise loaded.
- `VIBE_OUTPUT_LIMIT_RETRIES=0`: Vibe would otherwise discard an answer after opencode already streamed it.

opencode's `headerTimeout` and `chunkTimeout` wrap its own fetch, which Vibe never uses, so they are passed as `VIBE_API_TIMEOUT` and `VIBE_API_STREAM_IDLE_TIMEOUT`. The header timeout defaults to 180 s: stalled calls are worth retrying early, but high-effort reasoning needs more than 60 s. Vibe retries model calls itself, so opencode's retry is off.

`settings.baseURL`, custom headers, request body and sampling parameters are not supported.

## Sessions and History

opencode's history is the source of truth; Vibe's session is a cache that must match it before every Vibe turn.

- A step continues the Vibe session only if Vibe has seen every user message but the new one (`userSeen`; a steer counts). Otherwise, such as after an edit, undo or another model's turn, a new Vibe session starts with the history as one `<conversation-checkpoint>` through `session/context/inject`. Keep its wording factual: command-like text was refused as prompt injection.
- Tool results with no held call to answer (a crash, a restart, a stop between steps) are added to the same Vibe session as text, when they belong to the calls of Vibe's last reply (`calls`). Results of another model's calls mean Vibe missed its replies, so the history goes in a new session as above.
- **Prompt cache.** Adding to a Vibe session keeps Mistral's cache; a new session loses it for the whole conversation. Tools open every request, so they are declared in one fixed order, down to the keys of their schemas: Vibe sorts those keys in a session it resumed but not in one it started. Vibe sends its session ID as `x-affinity`, which survives a resume in another process.
- A new system prompt applies on `session/resume` with `interruptLeftTurn: true`, but Vibe silently ignores it for the session that is already open. So the provider opens an `ephemeral` session first, which leaves nothing on disk. A new model or effort is written to the live session; `resume` rejects a `model` field.
- Every `session/start` names `project: { kind: "none" }`. From 3.2.10, a start that leaves the field out stamps the local project whose folder holds the `cwd`, filing opencode's sessions under the user's checkout in Vibe's own project store and applying that project's settings. Every supported release takes the field, so it is sent whatever the version.
- opencode's compaction can leave the same number of user messages, so the start of the history Vibe saw is saved as a hash (`anchor`) next to `userSeen`.
- Once a day an idle process deletes the Vibe sessions that a resync left behind and those unused for 30 days. A later message starts a new one from opencode's history, without its old reasoning and images.
- The log has a line for each process start and each rebuilt session with its reason, and a warning when a step soon after another misses the prompt cache.
- A saved Vibe session that is gone (`not_found`) or open in another process (`conflict`) is replaced from opencode's history.
- **Vibe's automatic compaction cannot be turned off.** The provider raises each model's threshold through `VIBE_MODELS` (a top-level value does not override a model's own; Vibe clamps it under the window). If Vibe compacts anyway, the provider saves that at once and starts a new session from opencode's history. It shows as a `checkpoint` entry, not `session/compacted`.

### Steps

A step ends with `tool-calls` once every `opencode.*` effect of the model's response has its `tools/call`. No timing is needed: the effects arrive together with the usage update that closes the model call. The calls are then held, and the next step answers them. If anything else happened to the history meanwhile, they are answered with an error and the Vibe turn is interrupted.

After a failed stream Vibe clears the same entry and streams the retry into it, so the converter opens a new text part for each attempt.

`session/statsUpdated` carries running totals, so a step's usage is a difference, and the totals are saved across restarts. Its prices are zero for API keys; opencode uses models.dev prices.

## Processes

- A `vibe-app-server` has one session open at a time: a second `session/start` on a connection replaces the first. Each takes about 200 to 250 MB and 5 s of CPU to start, but opening another session in a running one takes 0.3 s. So a busy session has a process of its own, and an idle one's goes to any session that needs the same tools, key and timeouts. All Locations of a server share the processes and one limit (`vibe/session.ts`).
- Memory grows by about 1 MB per session a process has served. Allocator settings (`MALLOC_ARENA_MAX`, `PYTHONMALLOC`) and Python's (`PYTHONOPTIMIZE`, `PYTHONNODEBUGRANGES`) saved 6 MB at most.
- `runtime/updated` repeats Vibe's whole configuration (150 KB) every turn and is switched off with the `disabledNotifications` capability. Notifications that carry an `eventId` cannot be.
- `storage/sessions/delete` keeps a session that any process has open, its own included. The open one needs `session/delete`.
- Titles, summaries and compactions carry the chat's session ID, so a request-kind header sends them to a separate throwaway process. In the chat's process they would replace its session.
- Every notification needs `params`, even `{}`, or the server exits. Stdio lines can exceed 64 KB.
- Processes are stopped by closing stdin, then by recorded PID, never by name: names match the user's own Vibe.
- The socket must be listening before Vibe starts, and its path must stay under about 100 bytes.

## Versions

`contract.json` holds the minimum and tested Vibe versions, the socket protocol version and the Vibe files worth watching. The probe enforces the minimum only. For a newer release run `scripts/vibe-check.sh`, and raise `testedMax` only after `scripts/vibe-canary.py` passes on it. The canary also runs Vibe against a fake model on this machine, to check that each request starts with the whole one before it and that the longest result arrives whole. It creates a local project over its own working folder first, so that a start naming no project really would be stamped, and then checks that the `project: { kind: "none" }` the provider sends leaves the session unstamped.

Tests run the real client against a fake `vibe-app-server`; the fixtures are recordings from 3.2.0.

## Limits and Open Questions

- Needs Vibe on the same machine, on macOS or Linux. No remote workspaces.
- Goals, loops, worktrees, Vibe skills, agents, hooks, MCP servers, connectors, web tools and the sandbox are not used.
- Does Mistral permit opencode driving Vibe under its name, and using the `programmatic` entrypoint?
- Which route does Mistral intend for third-party tools? Without the socket, the fallbacks are a session MCP server (untested) or `initialize` once it allows direct tools.
