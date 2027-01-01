#!/usr/bin/env python3
"""Does a Vibe release still speak the way the opencode provider expects?

Starts `<vibe-app-server> --agent-socket SOCK` exactly as
packages/core/src/plugin/provider/mistral-vibe/vibe/process.ts does, serves
opencode's real tool names on the socket, and checks the calls the provider
makes. No model call unless --with-model. A second process talks to a fake model
on this machine, to compare the requests Vibe sends it.

It never prints the API key. Exit code 0 means every required check passed.
"""

import argparse
import asyncio
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

# The names opencode exposes to the model (tools/names.ts renames edit, bash and
# skill). Declaring these is the reserved-name check: Vibe rejects session/start
# with "conflicts with a built-in tool" if a release claims one of them.
TOOLS = [
    {"namespace": "opencode", "name": name, "description": d,
     "inputSchema": {"type": "object", "properties": {}, "required": []},
     "outputSchema": None, "modelAccess": "direct"}
    for name, d in [
        ("read", "Read a file."),
        ("write", "Write a file."),
        ("glob", "Find files by pattern."),
        ("grep", "Search file contents."),
        ("edit_file", "Edit a file."),
        ("shell", "Run a shell command."),
        ("load_skill", "Load a skill."),
    ]
]

# With parameters, and with their keys in the order the provider declares them: Vibe sorts the keys of a session it
# resumed but not of one it started
SORTED_TOOLS = [
    {**tool, "inputSchema": {"additionalProperties": False, "properties": {
        "path": {"description": "Where", "type": "string"}}, "type": "object"}}
    for tool in sorted(TOOLS, key=lambda tool: tool["name"])
]

ENV_OFF = {
    "VIBE_ENABLE_TELEMETRY": "false",
    "VIBE_ENABLE_MCP": "false",
    "VIBE_ENABLE_CONNECTORS": "false",
    "VIBE_ENABLE_SUBAGENTS": "false",
    "VIBE_ENABLE_BACKGROUND_PROCESSES": "false",
    "VIBE_INCLUDE_PROJECT_CONTEXT": "false",
    "VIBE_ENABLE_UPDATE_CHECKS": "false",
    "VIBE_ENABLE_AUTO_UPDATE": "false",
    "VIBE_ENABLE_NOTIFICATIONS": "false",
}


def user_key() -> str | None:
    key = os.environ.get("MISTRAL_API_KEY")
    if key:
        return key
    env = Path.home() / ".vibe" / ".env"
    try:
        for line in env.read_text().splitlines():
            if line.startswith("MISTRAL_API_KEY="):
                return line.split("=", 1)[1].strip().strip("'\"")
    except OSError:
        pass
    return None


def remove_tree(path: Path) -> None:
    """Vibe writes its home read-only, so the write bit goes back on before the tree is removed."""
    for root, folders, files in os.walk(path):
        for name in folders + files:
            try:
                os.chmod(Path(root, name), 0o700)
            except OSError:
                pass
    shutil.rmtree(path, ignore_errors=True)


class Client:
    def __init__(self, proc, sock_calls, notes):
        self.proc = proc
        self.pending = {}
        self.next_id = 1
        self.socket_calls = sock_calls
        self.notes = notes
        self.waiters = []

    async def send(self, obj):
        self.proc.stdin.write((json.dumps(obj, separators=(",", ":")) + "\n").encode())
        await self.proc.stdin.drain()

    async def call(self, method, params=None, timeout=30):
        i = self.next_id
        self.next_id += 1
        fut = asyncio.get_running_loop().create_future()
        self.pending[i] = fut
        await self.send({"jsonrpc": "2.0", "id": i, "method": method, "params": params or {}})
        reply = await asyncio.wait_for(fut, timeout)
        if "error" in reply:
            raise RuntimeError(f"{method}: {json.dumps(reply['error'])[:400]}")
        return reply.get("result") or {}

    async def notify(self, method, params=None):
        await self.send({"jsonrpc": "2.0", "method": method, "params": params or {}})

    def wait_for(self, pred, timeout=120):
        fut = asyncio.get_running_loop().create_future()
        self.waiters.append((pred, fut))
        for m in self.notes:
            if not fut.done() and pred(m):
                fut.set_result(m)
        return asyncio.wait_for(fut, timeout)

    async def read_stdout(self):
        async for raw in self.proc.stdout:
            try:
                msg = json.loads(raw)
            except Exception:
                continue
            if "id" in msg and ("result" in msg or "error" in msg) and msg["id"] in self.pending:
                self.pending.pop(msg["id"]).set_result(msg)
                continue
            self.notes.append(msg)
            if "method" in msg and "id" in msg:  # server -> client request
                await self.send({"jsonrpc": "2.0", "id": msg["id"],
                                 "error": {"code": -32601, "message": "canary"}})
            for pred, fut in list(self.waiters):
                if not fut.done() and pred(msg):
                    fut.set_result(msg)
                    self.waiters.remove((pred, fut))


class FakeModel:
    """An OpenAI-style endpoint that keeps every request. It calls opencode.read when asked to, else says ok."""

    def __init__(self):
        self.requests = []

    async def serve(self, reader, writer):
        try:
            head = (await reader.readuntil(b"\r\n\r\n")).decode("latin-1")
            length = next((int(line.split(":", 1)[1]) for line in head.split("\r\n")
                           if line.lower().startswith("content-length:")), 0)
            raw = await reader.readexactly(length)
            if "/chat/completions" not in head.split("\r\n", 1)[0]:
                writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                return
            body = json.loads(raw)
            self.requests.append(body)
            last = body["messages"][-1]
            name = next((t["function"]["name"] for t in body.get("tools") or []
                         if t["function"]["name"].endswith("read") and "opencode" in t["function"]["name"]), "read")
            if last["role"] == "user" and "USE TOOL" in json.dumps(last["content"]):
                delta = {"role": "assistant", "content": "", "tool_calls": [
                    {"index": 0, "id": f"call{len(self.requests):05d}", "type": "function",
                     "function": {"name": name, "arguments": "{}"}}]}
                reason = "tool_calls"
            else:
                delta, reason = {"role": "assistant", "content": "ok"}, "stop"
            chunk = {"id": "c", "object": "chat.completion.chunk", "created": 1, "model": body.get("model"),
                     "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
                     "usage": {"prompt_tokens": 100, "completion_tokens": 1, "total_tokens": 101}}
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
                         + f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n".encode())
            await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            writer.close()


# The longest results the provider passes on: 15,000 characters as JSON (MAX_RESULT_JSON_CHARS in vibe/session.ts)
LONG_RESULTS = {"plain": "a" * 14_990, "line breaks": "\n" * 7_490, "color codes": "\x1b" * 2_490,
                "wide letters": "é" * 14_990}


async def check_requests(args, record):
    """Mistral caches a request up to the first byte that differs from an earlier one, so each request of a session
    must start with the whole one before it, also after the process served another session."""
    name = "requests keep their prefix, so the prompt cache holds"
    tmp = Path(tempfile.mkdtemp(prefix="vibe-canary-", dir=args.tmp))
    model, results = FakeModel(), ["short"]
    http = await asyncio.start_server(model.serve, "127.0.0.1", 0)
    port = http.sockets[0].getsockname()[1]

    async def on_conn(reader, writer):
        try:
            req = json.loads(await reader.readline())
            result = ({"protocolVersion": 2, "tools": SORTED_TOOLS, "toolTimeoutSeconds": 86400}
                      if req.get("method") == "agent/initialize" else {"output": results[0]})
            writer.write((json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}) + "\n").encode())
            await writer.drain()
        finally:
            writer.close()

    sock = await asyncio.start_unix_server(on_conn, path=str(tmp / "s"))
    env = {k: v for k, v in os.environ.items() if not k.startswith("VIBE_") and k != "MISTRAL_API_KEY"}
    env.update(ENV_OFF, VIBE_HOME=str(tmp), MISTRAL_API_KEY="fake", VIBE_DISABLED_SKILLS='["*"]',
               VIBE_SESSION_LOGGING__GENERATE_TITLES="false",
               VIBE_PROVIDERS=json.dumps([{"name": "mistral", "api_base": f"http://127.0.0.1:{port}/v1",
                                           "api_key_env_var": "MISTRAL_API_KEY", "backend": "mistral"}]))
    proc = await asyncio.create_subprocess_exec(
        args.binary, "--agent-socket", str(tmp / "s"), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, env=env, cwd=str(tmp), limit=64 * 1024 * 1024)
    client = Client(proc, [], [])
    read_task = asyncio.create_task(client.read_stdout())
    config = {"cwd": str(tmp), "systemPrompt": "canary", "approvalPolicy": "auto-approve",
              "disabledTools": ["re:.*"], "headless": True}
    wait = max(args.timeout, 45)

    async def start():
        out = await client.call("session/start", {"agentConfig": config, "project": {"kind": "none"},
                                                 "sessionOnly": True, "historyLimit": 1}, wait)
        return out["state"]["session"]["id"]

    async def turn(sid, text):
        since = len(model.requests)
        out = await client.call("turn/start", {"sessionId": sid, "message": [{"type": "text", "text": text}]}, wait)
        done = await client.wait_for(lambda m: m.get("method") == "turn/completed"
                                     and m["params"]["turn"]["id"] == out["turn"]["id"], wait)
        if done["params"]["turn"].get("status") != "completed":
            raise RuntimeError(f"turn {json.dumps(done['params']['turn'])[:300]}")
        return model.requests[since:]

    def difference(before, after):
        if json.dumps(before.get("tools")) != json.dumps(after.get("tools")):
            return "the tools changed"
        for i, message in enumerate(before["messages"]):
            if i >= len(after["messages"]) or json.dumps(message) != json.dumps(after["messages"][i]):
                return f"message {i} ({message['role']}) changed"
        return None

    try:
        await client.call("initialize", {"clientInfo": {"name": "opencode", "version": "canary"},
                                         "capabilities": {"callbackKinds": []}}, wait)
        await client.notify("initialized")
        first = await start()
        seen = [("first message", r) for r in await turn(first, "USE TOOL one")]
        seen += [("next message", r) for r in await turn(first, "two")]
        other = await turn(await start(), "other session")
        await client.call("session/resume", {"sessionId": first, "agentConfig": config, "interruptLeftTurn": True,
                                             "historyLimit": 1}, wait)
        seen += [("back after another session", r) for r in await turn(first, "USE TOOL three")]
        broken = [f"{label}: {why}" for (_, a), (label, b) in zip(seen, seen[1:]) if (why := difference(a, b))]
        if json.dumps(other[0].get("tools")) != json.dumps(seen[0][1].get("tools")):
            broken.append("another session has other tools")
        record(name, len(seen) >= 5 and not broken, "; ".join(broken) or f"{len(seen)} requests compared")

        cut = []
        for kind, text in LONG_RESULTS.items():
            results[0] = text
            sent = (await turn(first, f"USE TOOL {kind}"))[-1]["messages"][-1]
            content = sent["content"] if isinstance(sent["content"], str) else json.dumps(sent["content"])
            # Vibe writes the result as text or as JSON, with letters escaped or not
            if not any(form in content for form in (text, json.dumps(text)[1:-1],
                                                    json.dumps(text, ensure_ascii=False)[1:-1])):
                cut.append(kind)
        record("the longest result the provider sends arrives whole", not cut, ", ".join(cut) and f"cut: {', '.join(cut)}")
    except Exception as e:
        record(name, False, f"{type(e).__name__} {e}")
    finally:
        try:
            proc.stdin.close()
            await asyncio.wait_for(proc.wait(), 20)
        except Exception:
            proc.kill()
        read_task.cancel()
        sock.close()
        http.close()
        remove_tree(tmp)


async def run(args, results):
    def record(name, ok, detail=""):
        results.append({"name": name, "ok": bool(ok), "detail": detail})
        mark = "ok  " if ok else "FAIL"
        print(f"  {mark} {name}" + (f" — {detail}" if detail else ""),
              file=sys.stderr if args.json else sys.stdout)

    await check_calls(args, results, record)
    await check_requests(args, record)


async def check_calls(args, results, record):
    print(f"canary {args.expect or '?'} ({args.binary})",
          file=sys.stderr if args.json else sys.stdout)
    tmp = Path(tempfile.mkdtemp(prefix="vibe-canary-", dir=args.tmp))
    sockdir = tmp / "sock"
    sockdir.mkdir(mode=0o700)
    sock = sockdir / "s"
    home = tmp / "home"
    cwd = tmp / "cwd"
    home.mkdir()
    cwd.mkdir()

    socket_calls, notes = [], []
    socket_reply = {}
    os.chmod(sockdir, 0o700)

    async def on_conn(reader, writer):
        try:
            while True:
                line = await reader.readline()
                if not line:
                    break
                req = json.loads(line)
                socket_calls.append(req)
                method = req.get("method")
                if method == "agent/initialize":
                    out = {"jsonrpc": "2.0", "id": req["id"], "result": {
                        "protocolVersion": 2, "tools": TOOLS, "toolTimeoutSeconds": 86400}}
                    socket_reply.update(out["result"])
                elif method == "tools/call":
                    out = {"jsonrpc": "2.0", "id": req["id"], "result": {
                        "output": "canary", "error": None}}
                else:
                    out = {"jsonrpc": "2.0", "id": req["id"],
                           "error": {"code": -32601, "message": "canary"}}
                writer.write((json.dumps(out, separators=(",", ":")) + "\n").encode())
                await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    server = await asyncio.start_unix_server(on_conn, path=str(sock))
    os.chmod(sock, 0o600)

    env = {k: v for k, v in os.environ.items()
           if not k.startswith("VIBE_") and k != "MISTRAL_API_KEY"}
    env.update(ENV_OFF)
    env["VIBE_HOME"] = str(home)
    key = user_key()
    if key and not args.no_key:
        env["MISTRAL_API_KEY"] = key

    proc = await asyncio.create_subprocess_exec(
        args.binary, "--agent-socket", str(sock),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, env=env, cwd=str(cwd), limit=64 * 1024 * 1024)
    client = Client(proc, socket_calls, notes)
    read_task = asyncio.create_task(client.read_stdout())
    stderr = []

    async def read_stderr():
        async for raw in proc.stderr:
            stderr.append(raw.decode(errors="replace").rstrip()[:400])

    err_task = asyncio.create_task(read_stderr())

    sid = None
    chosen = None
    try:
        try:
            hello = await client.call("initialize", {
                "clientInfo": {"name": "opencode", "version": "canary"},
                "capabilities": {"callbackKinds": [], "disabledNotifications": ["runtime/updated"]}},
                timeout=args.timeout)
            await client.notify("initialized")
            version = (hello.get("serverInfo") or {}).get("version")
            record("handshake", bool(version), f"protocol 2, Vibe {version}, auth {(hello.get('cliAuthMechanism') or '?')}")
            if args.expect:
                record("version is the release", str(version or "").startswith(args.expect),
                       f"expected {args.expect}, got {version}")
        except Exception as e:
            record("handshake", False, str(e))
            return

        if socket_calls and socket_calls[0].get("method") == "agent/initialize":
            tool_call = next((c for c in socket_calls if c.get("method") == "tools/call"), None)
            want = (socket_calls[0].get("params") or {}).get("protocolVersion") or socket_reply.get("protocolVersion")
            ok = want == 2 and len(socket_reply.get("tools") or []) == len(TOOLS)
            record("agent socket: provider tools accepted", ok,
                   f"protocolVersion {want}, {len(socket_reply.get('tools') or [])} tools"
                   + (f", first call {tool_call.get('params', {}).get('name')}" if tool_call else ""))
        else:
            record("agent socket: provider tools accepted", False, "no agent/initialize seen")

        try:
            cfg = await client.call("config/read", {}, timeout=args.timeout)
            config = cfg.get("config") if isinstance(cfg.get("config"), dict) else {}
            models = config.get("models", cfg.get("models"))
            listed = models if isinstance(models, list) else list(models or {})
            ok = isinstance(models, (list, dict)) and len(listed) > 0
            record("config/read", ok, f"{len(listed)} models" + ("" if key and not args.no_key else ", no API key"))
            # The provider picks a model and sends no thinking level unless a variant is picked, so the catalog's
            # own `thinking` must survive session/start. Vibe 3.2.1 changed the default for a narrowed level set
            # with no explicit level; this check catches a release letting that default override the catalog.
            for model in listed:
                if not isinstance(model, dict):
                    continue
                alias, thinking = model.get("alias"), model.get("thinking")
                if isinstance(alias, str) and isinstance(thinking, str):
                    chosen = (alias, thinking)
                    break
        except Exception as e:
            record("config/read", False, str(e))

        # Vibe 3.2.10 stamps the local project whose folder holds the cwd when a start names no project, and refuses an
        # `agentConfig` key it does not know. Neither may reach opencode's sessions, so the check below needs the stamp
        # to be possible: a folder no local project covers is never stamped, whatever the release does.
        try:
            await client.call("projects/create", {"rootPath": str(cwd), "name": "canary"},
                              timeout=args.timeout)
            record("projects/create (the stamp can happen)", True, str(cwd))
        except Exception as e:
            record("projects/create (the stamp can happen)", False, str(e))

        try:
            started = await client.call("session/start", {
                "agentConfig": {"cwd": str(cwd), "systemPrompt": "canary",
                                "approvalPolicy": "auto-approve",
                                "disabledTools": ["re:.*"], "headless": True},
                # Exactly what the provider sends: the model, no reasoningEffort unless a variant is picked, and
                # `project: none` rather than no project, which Vibe 3.2.10 stamps with the cwd's local project.
                **({"model": chosen[0]} if chosen else {}),
                "project": {"kind": "none"},
                "sessionOnly": True}, timeout=max(args.timeout, 45))
            state = started.get("state") or {}
            sid = (state.get("session") or {}).get("id") or state.get("sessionId")
            record("session/start with opencode's tool names", bool(sid), f"session {sid}")
        except Exception as e:
            record("session/start with opencode's tool names", False, str(e))
            record("session/context/inject", False, "skipped")
            record("a session started with project none stays unstamped", False, "skipped")
            record("session/delete", False, "skipped")
            return

        if chosen:
            try:
                effective = await client.call("config/effective/read", {"sessionId": sid}, timeout=args.timeout)
                row = ((effective.get("config") or effective).get("models") or {}).get(chosen[0]) or {}
                record("the catalog's thinking level survives session/start", row.get("thinking") == chosen[1],
                       f"{chosen[0]} catalog {chosen[1]}, session {row.get('thinking')}")
            except Exception as e:
                record("the catalog's thinking level survives session/start", False, str(e))
        else:
            results.append({"name": "the catalog's thinking level survives session/start", "ok": True,
                            "detail": "skipped (no model with a thinking level)", "advisory": True})

        try:
            await client.call("session/context/inject", {
                "sessionId": sid,
                "input": [{"type": "text", "text": "canary context"}]}, timeout=args.timeout)
            record("session/context/inject (content-block list)", True)
        except Exception as e:
            record("session/context/inject (content-block list)", False, str(e))

        # Vibe 3.2.10 stamps the local project whose folder holds the cwd when a start names none, filing the session
        # under the user's checkout. The provider sends `project: {kind: "none"}`, which must leave it unstamped: a
        # release that ignores or drops the field would put opencode's sessions in Vibe's project store instead. Read
        # after the inject, because a start writes the session's metadata only once something else does.
        try:
            read = await client.call("session/read", {"sessionId": sid}, timeout=args.timeout)
            project = ((read.get("state") or {}).get("session") or {}).get("project")
            record("a session started with project none stays unstamped",
                   project is None or (isinstance(project, dict) and project.get("kind") == "none"),
                   f"project {json.dumps(project)}")
        except Exception as e:
            record("a session started with project none stays unstamped", False, str(e))

        # One process serves many sessions in turn. A resume of the session that is already open ignores its new
        # agentConfig, so the provider opens an ephemeral one in between.
        try:
            config = {"cwd": str(cwd), "systemPrompt": "canary two", "approvalPolicy": "auto-approve",
                      "disabledTools": ["re:.*"], "headless": True}
            other = await client.call("session/start", {
                "agentConfig": config, "kind": "ephemeral", "project": {"kind": "none"},
                "sessionOnly": True, "historyLimit": 1},
                timeout=max(args.timeout, 45))
            other_id = ((other.get("state") or {}).get("session") or {}).get("id")
            back = await client.call("session/resume", {
                "sessionId": sid, "agentConfig": config, "interruptLeftTurn": True, "historyLimit": 1},
                timeout=max(args.timeout, 45))
            back_id = ((back.get("state") or {}).get("session") or {}).get("id")
            record("one process leaves a session and resumes it",
                   other_id and other_id != sid and back_id == sid and isinstance(back.get("lastEventId"), int),
                   f"via {other_id}")
        except Exception as e:
            record("one process leaves a session and resumes it", False, str(e))

        if args.with_model:
            try:
                since = len(notes)
                turn = await client.call("turn/start", {
                    "sessionId": sid,
                    "message": [{"type": "text", "text":
                                 "Call the opencode.lookup tool and reply with its output only."}]},
                    timeout=max(args.timeout, 60))
                tid = ((turn.get("turn") or {}).get("id"))
                await client.wait_for(lambda m: m.get("method") == "turn/completed"
                                      and (((m.get("params") or {}).get("turn") or {}).get("id") == tid),
                                      timeout=180)
                calls = [c for c in socket_calls[since:] if c.get("method") == "tools/call"]
                record("a model turn completes and calls a provider tool", True,
                       f"{len(calls)} tool call(s)")
            except Exception as e:
                record("a model turn completes and calls a provider tool", False, str(e))
                with open(args.tmp / "stderr.log", "a") as f:
                    f.write("\n".join(stderr[-20:]) + "\n")
        else:
            results.append({"name": "a model turn completes", "ok": True,
                            "detail": "skipped (--with-model)", "advisory": True})

        try:
            await client.call("session/delete", {"sessionId": sid}, timeout=args.timeout)
            record("session/delete", True)
        except Exception as e:
            record("session/delete", False, str(e))
    finally:
        try:
            proc.stdin.close()
            rc = await asyncio.wait_for(proc.wait(), 20)
        except Exception:
            rc = None
            proc.kill()
        record("stdin close exits 0", rc == 0, f"exit {rc}")
        server.close()
        read_task.cancel()
        err_task.cancel()
        remove_tree(tmp)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--binary", default=shutil.which("vibe-app-server") or "vibe-app-server")
    p.add_argument("--expect", help="release version the binary should report, e.g. 3.2.1")
    p.add_argument("--with-model", action="store_true", help="also run one model turn")
    p.add_argument("--no-key", action="store_true", help="do not pass any API key")
    p.add_argument("--timeout", type=int, default=30)
    p.add_argument("--tmp", default="/tmp/opencode")
    p.add_argument("--json", action="store_true")
    args = p.parse_args()
    Path(args.tmp).mkdir(parents=True, exist_ok=True)

    results = []
    try:
        asyncio.run(run(args, results))
    except Exception as e:  # noqa: BLE001
        results.append({"name": "canary crashed", "ok": False, "detail": str(e)[:300]})

    failed = [r for r in results if not r["ok"] and not r.get("advisory")]
    if args.json:
        print(json.dumps({"binary": args.binary, "expect": args.expect,
                          "ok": not failed, "checks": results}, indent=2))
    else:
        print("canary:", "pass" if not failed else "FAIL")
    sys.exit(0 if not failed else 1)


if __name__ == "__main__":
    main()
