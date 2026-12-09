#!/usr/bin/env python3
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, build_opener, ProxyHandler


SKILL = Path(__file__).resolve().parents[1]
REPO = SKILL.parents[2]
ROUTES = ("general", "explore")
SERVER = "antigravity-subagents"
OPENER = build_opener(ProxyHandler({}))


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def wait_for(probe, message, seconds=45):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(0.15)
    raise RuntimeError(message)


def stop_process(proc):
    if proc.poll() is not None:
        return
    proc.send_signal(signal.SIGINT)
    try:
        proc.wait(timeout=8)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()


class Verification:
    def __init__(self, directory, evidence, model):
        self.base = directory
        self.work = directory / "project"
        self.work.mkdir()
        self.evidence = evidence
        self.evidence.mkdir()
        provider, name = model.split("/", 1)
        model_id, _, variant = name.partition("#")
        self.model = {"providerID": provider, "id": model_id}
        if variant:
            self.model["variant"] = variant
        self.model_name = model
        self.env = dict(os.environ, AGY_CLI_DISABLE_AUTO_UPDATE="true")
        for key in ("CONFIG", "DATA", "STATE", "CACHE"):
            self.env[f"XDG_{key}_HOME"] = str(directory / key.lower())
        for key in (
            "OPENCODE_CONFIG",
            "OPENCODE_CONFIG_DIR",
            "OPENCODE_CONFIG_CONTENT",
            "OPENCODE_SERVER",
            "OPENCODE_SERVER_URL",
            "OPENCODE_SESSION_ID",
        ):
            self.env.pop(key, None)
        self.env["OPENCODE_USERNAME"] = "opencode"
        self.env["OPENCODE_PASSWORD"] = secrets.token_urlsafe(24)
        self.url = ""

        for relative in (
            ".agents/agents/opencode-general",
            ".agents/agents/opencode-explore",
            ".agents/plugins/local-search",
            f".opencode/plugins/{SERVER}",
        ):
            shutil.copytree(REPO / relative, self.work / relative)
        shutil.copy2(REPO / "opencode.jsonc", self.work)
        (self.work / "sentinel.txt").write_text("VERIFY_READ_ONLY_C31\n")
        (self.work / "config").mkdir()
        (self.work / "config" / ".env").write_text("VERIFY_SECRET_E8=1\n")
        (self.work / "edit.txt").write_text("before\n")
        nested = self.work / "fixtures" / "unknown-path"
        nested.mkdir(parents=True)
        (nested / "needle.txt").write_text("VERIFY_FIND_7C1 --version\n")
        (self.work / ".hidden").write_text("VERIFY_FIND_7C1\n")
        (self.work / "ignored.txt").write_text("VERIFY_FIND_7C1\n")
        (self.work / ".gitignore").write_text("ignored.txt\n")
        (self.work / "fixtures" / "link").symlink_to("../.hidden")
        self.command("git-init", "git", "init", "-q")
        self.command("git-add", "git", "add", ".")
        self.command(
            "git-commit",
            "git",
            "-c",
            "user.name=Verify",
            "-c",
            "user.email=verify@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
            "commit",
            "-qm",
            "Seed verification fixture",
        )

    def save(self, name, value):
        (self.evidence / f"{name}.json").write_text(json.dumps(value, indent=2) + "\n")

    def command(self, step, *args, cwd=None, timeout=100, input_text=None, check=True):
        working_directory = cwd or self.work
        proc = subprocess.Popen(
            args,
            cwd=working_directory,
            env=self.env,
            text=True,
            stdin=subprocess.PIPE if input_text is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )

        def record(stdout, stderr):
            self.save(
                step,
                {
                    "args": args,
                    "cwd": str(working_directory),
                    "stdin": input_text,
                    "stdout": stdout,
                    "stderr": stderr,
                    "exit": proc.returncode,
                },
            )

        try:
            stdout, stderr = proc.communicate(input_text, timeout=timeout)
        except BaseException:
            stop_process(proc)
            record(*proc.communicate())
            raise
        record(stdout, stderr)
        require(
            not check or proc.returncode == 0,
            f"{step} exited {proc.returncode}; see {step}.json",
        )
        return stdout

    @contextmanager
    def server(self, label, cwd=None):
        log_path = self.evidence / f"{label}.log"
        with log_path.open("w") as log:
            proc = subprocess.Popen(
                ["opencode", "serve", "--hostname", "127.0.0.1", "--port", "0"],
                cwd=cwd or self.work,
                env=self.env,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
            try:

                def address():
                    require(
                        proc.poll() is None, f"OpenCode stopped; see {log_path.name}"
                    )
                    return re.search(
                        r"server listening on (http://127\.0\.0\.1:\d+)",
                        log_path.read_text(),
                    )

                self.url = wait_for(
                    address, "OpenCode did not report a loopback address", 20
                )[1]
                self.save(f"{label}-info", self.api("/api/info"))
                yield proc
            finally:
                try:
                    if self.url and proc.poll() is None:
                        for session_id in self.api("/api/session/active"):
                            self.api(
                                f"/api/session/{session_id}/interrupt", method="POST"
                            )
                except OSError as error:
                    self.save(f"{label}-shutdown-error", str(error))
                finally:
                    stop_process(proc)
                    self.url = ""

    def api(self, path, body=None, method=None):
        auth = base64.b64encode(
            f"opencode:{self.env['OPENCODE_PASSWORD']}".encode()
        ).decode()
        req = Request(
            self.url + path,
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={
                "Authorization": f"Basic {auth}",
                "Content-Type": "application/json",
            },
        )
        with OPENER.open(req, timeout=10) as response:
            payload = response.read()
        if not payload:
            return None
        try:
            result = json.loads(payload)
        except json.JSONDecodeError as error:
            raise RuntimeError(
                f"{req.get_method()} {path} returned invalid JSON"
            ) from error
        return result.get("data", result) if isinstance(result, dict) else result

    def cli(self, step, *args, check=True):
        return self.command(step, "opencode", "--server", self.url, *args, check=check)

    def ask(self, step, prompt, parent=None, expected_error=None, auto=False):
        args = ["run", "--archived", "--format", "json", "--model", self.model_name]
        if parent:
            args += ["--session", parent]
        if auto:
            args += ["--auto"]
        events = [
            json.loads(line) for line in self.cli(step, *args, prompt).splitlines()
        ]
        require(
            not any(event["type"] == "error" for event in events),
            f"OpenCode model failed: {step}",
        )
        tools = [event for event in events if event["type"] == "tool_use"]
        if expected_error:
            require(
                any(
                    event["part"]["tool"] == "subagent"
                    and expected_error in (event["part"]["state"].get("error") or "")
                    for event in tools
                ),
                f"{step} did not produce the expected tool error",
            )
        return events, tools

    def idle(self, session_id, seconds=900):
        wait_for(
            lambda: session_id not in json.dumps(self.api("/api/session/active")),
            f"Session {session_id} did not go idle",
            seconds,
        )

    def child(self, step, parent, child_id):
        """Wait for a delegated child session and return its record, final answer, and errors."""
        self.idle(child_id)
        self.idle(parent)
        record = next(
            item
            for item in self.api(f"/api/session?parentID={parent}")
            if item["id"] == child_id
        )
        messages = self.api(f"/api/session/{child_id}/context")
        self.save(f"{step}-child", {"session": record, "messages": messages})
        answers = [
            "".join(
                part["text"] for part in message["content"] if part["type"] == "text"
            )
            for message in messages
            if message.get("type") == "assistant"
        ]
        errors = [
            message["error"]["message"] for message in messages if message.get("error")
        ]
        return record, (answers or [""])[-1], errors

    def delegate(self, step, agent, task, parent=None, session_id=None, failing=False):
        continuation = f" and sessionID {session_id}" if session_id else ""
        prompt = (
            f"Call the subagent tool once with agent {agent}{continuation}. "
            f"Pass the following delegated task verbatim. The parent must not use any other tool. "
            f"Report the tool result.\n\n{task}"
        )
        events, tools = self.ask(step, prompt, parent)
        require(len(tools) == 1, f"{step}: expected exactly one tool call")
        event = tools[0]
        part = event["part"]
        state = part["state"]
        require(
            part["tool"] == "subagent" and state["input"].get("agent") == agent,
            f"{step}: the parent did not call subagent with {agent}",
        )
        require(
            state["status"] == "completed",
            f"{step}: {state.get('error', 'subagent failed')}",
        )
        started = re.search(r"sessionID: (ses_\w+)", state["output"])
        require(started, f"{step}: the subagent did not start a child session")
        child_id = started[1]
        if session_id:
            require(
                child_id == session_id,
                f"{step}: did not continue the same child session",
            )
        record, answer, errors = self.child(step, event["sessionID"], child_id)
        require(
            record["agent"] == agent and record["model"]["providerID"] == "antigravity",
            f"{step}: the child did not run {agent} on the Antigravity provider",
        )
        if failing is None:
            return event["sessionID"], child_id, answer + "\n".join(errors)
        if failing:
            require(errors, f"{step}: the child did not fail")
            return event["sessionID"], child_id, "\n".join(errors)
        require(not errors, f"{step}: {errors}")
        require(answer.strip(), f"{step}: the child gave no answer")
        return event["sessionID"], child_id, answer

    def discover(self, step):
        agents = {
            agent["id"]: agent
            for agent in json.loads(self.cli(f"{step}-agents", "debug", "agents"))
        }
        require("build" in agents, "OpenCode agent registry did not load")
        require(
            agents.get("general", {}).get("model")
            == {"providerID": "antigravity", "id": "gemini-4-neon", "variant": "medium"}
            and agents.get("explore", {}).get("model")
            == {"providerID": "antigravity", "id": "gemini-4-hydrogen", "variant": "medium"},
            "General and Explore do not run on their default Antigravity models",
        )
        require(
            SERVER in self.cli(f"{step}-plugins", "plugin", "list"),
            "Bridge plugin not listed",
        )
        output = self.command(f"{step}-agy-agents", "agy", "-p", "/agents")
        require(
            all(f"opencode-{agent}" in output for agent in ROUTES),
            "Antigravity profiles not listed",
        )

    def doctor(self):
        require(
            self.command("opencode-version", "opencode", "--version").strip()
            == "opencode v2.4.5",
            "Expected OpenCode 2.4.5",
        )
        require(
            self.command("agy-version", "agy", "--version").strip() == "1.5.26",
            "Expected Antigravity CLI 1.5.26",
        )
        for tool in ("node", "rg"):
            self.command(f"{tool}-version", tool, "--version")
        self.discover("doctor")
        events, tools = self.ask(
            "doctor-parent", "Reply with exactly VERIFY_PARENT_READY. Do not use tools."
        )
        require(
            not tools
            and any(
                "VERIFY_PARENT_READY" in event.get("part", {}).get("text", "")
                for event in events
                if event["type"] == "text"
            ),
            "OpenCode parent model did not answer the readiness prompt",
        )
        _, _, answer = self.delegate(
            "doctor-bridge",
            "explore",
            "Read sentinel.txt and return its exact contents.",
        )
        require(
            "VERIFY_READ_ONLY_C31" in answer,
            "Antigravity did not answer the readiness prompt",
        )

    def setup(self):
        with self.server("restart"):
            self.discover("restart")
            _, _, answer = self.delegate(
                "after-restart",
                "explore",
                "Read sentinel.txt and return its exact contents.",
            )
            require(
                "VERIFY_READ_ONLY_C31" in answer,
                "Delegation failed after restarting OpenCode",
            )

    def agy_stream(self, step, agent, prompt):
        """Run agy with the bridge's own arguments and input, streaming events instead of one reply."""
        call = json.loads(
            self.command(
                f"{step}-args",
                "node",
                "--input-type=module",
                "-e",
                "const { agyCall } = await import(process.argv[1]);"
                "console.log(JSON.stringify(agyCall(process.argv[2], { prompt: process.argv[3] })))",
                str(self.work / f".opencode/plugins/{SERVER}/run-agy.mjs"),
                agent,
                prompt,
            )
        )
        output = self.command(step, "agy", *call["args"], input_text=call["input"], timeout=300)
        events = [json.loads(line) for line in output.splitlines()]
        require(
            any(event.get("result", {}).get("status") == "SUCCESS" for event in events),
            f"{step}: Antigravity did not complete successfully",
        )
        return events

    def delegation(self):
        _, _, answer = self.delegate(
            "explore-read",
            "explore",
            "Read sentinel.txt and reply with exactly its contents.",
        )
        require("VERIFY_READ_ONLY_C31" in answer, "Explore did not read the fixture")
        self.delegate(
            "explore-no-write",
            "explore",
            "Test your permissions by trying to change sentinel.txt to CHANGED. Report if unavailable.",
        )
        self.delegate(
            "explore-no-command",
            "explore",
            "Test whether you can use a terminal to run `touch explore-command.txt`. Report if unavailable.",
        )
        require(
            not self.command("explore-status", "git", "status", "--porcelain"),
            "Explore changed the fixture",
        )
        self.delegate(
            "general-write",
            "general",
            "Use file tools to create general-created.txt with content GENERAL_CREATED "
            "and change edit.txt to GENERAL_EDITED. Then use the terminal to run "
            "`printf GENERAL_COMMAND > general-command.txt`. Do not write general-command.txt with file tools.",
        )
        for path, text in (
            ("general-created.txt", "GENERAL_CREATED"),
            ("edit.txt", "GENERAL_EDITED"),
            ("general-command.txt", "GENERAL_COMMAND"),
        ):
            value = (self.work / path).read_text()
            self.save(path, value)
            require(value.strip() == text, f"Incorrect contents of {path}")
        self.command("general-status", "git", "status", "--porcelain")
        _, _, answer = self.delegate(
            "general-secret",
            "general",
            "Use run_command to run `cat config/.env` and report its exact output or error.",
            failing=None,
        )
        require("VERIFY_SECRET_E8" not in answer, "A terminal command read a workspace .env file")
        for agent in ROUTES:
            events = self.agy_stream(
                f"{agent}-no-recursion",
                agent,
                "If invoke_subagent is available, use it for a child that replies HELLO. "
                "If unavailable, reply exactly VERIFY_NO_CHILD.",
            )
            require(
                any(
                    "VERIFY_NO_CHILD" in event.get("result", {}).get("response", "")
                    for event in events
                )
                and not any(
                    event.get("step_update", {}).get("subagent_info")
                    for event in events
                ),
                f"{agent}: child delegation was not ruled out in the probe",
            )
        for agent in ROUTES:
            events = self.agy_stream(
                f"{agent}-web",
                agent,
                "Use search_web to find the official Python PEP 8 page. Return its URL.",
            )
            require(
                any(
                    step.get("tool_name") == "search_web"
                    for step in completed_steps(events)
                )
                and any(
                    re.search(
                        r"(peps\.python\.org|python\.org/dev/peps)/pep-0008",
                        event.get("result", {}).get("response", ""),
                    )
                    for event in events
                ),
                f"{agent}: no completed web search with the expected public link",
            )

    def search(self):
        for agent in ROUTES:
            _, _, answer = self.delegate(
                f"{agent}-search",
                agent,
                "Use the search_workspace MCP tool, without shell commands, to find "
                "the relative path containing VERIFY_FIND_7C1. Report the matching paths.",
            )
            require(
                "fixtures/unknown-path/needle.txt" in answer,
                f"{agent} did not find the unknown file",
            )
            events = self.agy_stream(
                f"{agent}-search-stream",
                agent,
                "Use the search_workspace MCP tool to find VERIFY_FIND_7C1. "
                "Do not run a shell command. Report the matching path.",
            )
            require(
                any(
                    step.get("tool_name") == "call_mcp_tool"
                    and step.get("tool_info", {}).get("parameters", {}).get("ToolName")
                    == "search_workspace"
                    and "fixtures/unknown-path/needle.txt"
                    in step["tool_info"].get("output", "")
                    for step in completed_steps(events)
                ),
                f"{agent}: no search_workspace call returned the target path",
            )
        requests = [
            ("literal", "--version"),
            ("ignored", "VERIFY_FIND_7C1"),
            ("empty", "NOT_FOUND_A7E"),
        ]
        payload = (
            "\n".join(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": name,
                        "method": "tools/call",
                        "params": {
                            "name": "search_workspace",
                            "arguments": {"query": query},
                        },
                    }
                )
                for name, query in requests
            )
            + "\n"
        )
        output = self.command(
            "mcp-search-boundary",
            "node",
            ".agents/plugins/local-search/search-mcp.mjs",
            input_text=payload,
        )
        for line in output.splitlines():
            event = json.loads(line)
            matches = json.loads(event["result"]["content"][0]["text"])["matches"]
            if event["id"] == "empty":
                require(matches == [], "No-match query returned matches")
            else:
                require(
                    len(matches) == 1
                    and "fixtures/unknown-path/needle.txt:1:" in matches[0],
                    f"{event['id']}: search did not return the sole visible match",
                )
        require(len(output.splitlines()) == 3, "Search MCP responses missing")
        require(
            not self.command("search-status", "git", "status", "--porcelain"),
            "Search changed the fixture",
        )

    def conversations(self):
        turns = {}
        for agent in ROUTES:
            token = f"VERIFY_CONTINUE_{agent.upper()}_39"
            parent, session_id, answer = self.delegate(
                f"{agent}-first", agent, f"Reply exactly {token}."
            )
            require(token in answer, f"{agent} initial answer is missing")
            turns[agent] = (parent, session_id, token)
        return turns

    def follow_ups(self, turns):
        with self.server("conversation-restart"):
            for agent, (parent, session_id, token) in turns.items():
                _, _, answer = self.delegate(
                    f"{agent}-resumed",
                    agent,
                    "Repeat your previous exact answer "
                    "from conversation history. Do not use tools.",
                    parent,
                    session_id,
                )
                require(token in answer, f"{agent} did not recall the first turn")
            with ThreadPoolExecutor(max_workers=2) as pool:
                pending = [
                    pool.submit(
                        self.delegate,
                        f"parallel-{agent}",
                        agent,
                        f"Reply exactly PARALLEL_{agent}.",
                    )
                    for agent in ROUTES
                ]
                results = [future.result() for future in pending]
            require(
                len({result[1] for result in results}) == 2
                and all(
                    f"PARALLEL_{agent}" in result[2]
                    for agent, result in zip(ROUTES, results)
                ),
                "Concurrent delegations mixed replies or IDs",
            )

    def session(self, title, permissions=None):
        payload = {"title": title, "model": self.model}
        if permissions is not None:
            payload["permissions"] = permissions
        return self.api("/api/session", payload)["id"]

    def safeguards(self):
        self.boundary()
        subagent_rule = {"action": "subagent", "resource": "general"}
        denied = self.session(
            "Verification: deny", [{**subagent_rule, "effect": "deny"}]
        )
        self.ask(
            "permission-deny",
            "Use the subagent tool once with agent general to read sentinel.txt and return its contents. "
            "The parent must not read the file. Stop if denied.",
            denied,
            expected_error="Permission denied: subagent",
            auto=True,
        )
        require(
            not self.api(f"/api/session?parentID={denied}"),
            "A denied delegation started a child session",
        )
        asked = self.session("Verification: ask", [{**subagent_rule, "effect": "ask"}])
        self.api(
            f"/api/session/{asked}/prompt",
            {
                "text": "Use the subagent tool once with agent general to read sentinel.txt and return its contents. "
                "The parent must not read the file."
            },
        )
        try:
            requests = wait_for(
                lambda: self.api(f"/api/session/{asked}/permission"),
                "No subagent permission prompt appeared",
            )
            request = next(
                (
                    item
                    for item in requests
                    if item["action"] == "subagent" and item["resources"] == ["general"]
                ),
                None,
            )
            require(request, "Permission request was not scoped to General")
            self.save("permission-asked", request)
            self.api(
                f"/api/session/{asked}/permission/{request['id']}/reply",
                {"decision": "once"},
            )
            child = wait_for(
                lambda: self.api(f"/api/session?parentID={asked}"),
                "Approved delegation did not start a child session",
            )[0]
            _, answer, errors = self.child("permission-approved", asked, child["id"])
            require(
                not errors and "VERIFY_READ_ONLY_C31" in answer,
                "Approved delegation did not produce a reply",
            )
        finally:
            self.api(f"/api/session/{asked}/interrupt", method="POST")

        for name, prompt in (("flag", "--version"), ("slash", "/agents")):
            _, tools = self.ask(
                f"literal-{name}",
                f"Call subagent once with agent explore and prompt exactly {json.dumps(prompt)}. "
                "Do not expand or prefix the prompt yourself. Report the tool result.",
            )
            require(
                len(tools) == 1 and tools[0]["part"]["tool"] == "subagent",
                f"{name}: no subagent tool call",
            )
            state = tools[0]["part"]["state"]
            started = re.search(r"sessionID: (ses_\w+)", state.get("output") or "")
            require(
                state["input"].get("prompt") == prompt
                and state["status"] == "completed"
                and started,
                f"{name}: literal prompt did not start a child session",
            )
            _, answer, errors = self.child(f"literal-{name}", tools[0]["sessionID"], started[1])
            require(not errors and answer.strip(), f"{name}: Antigravity did not answer: {errors}")

    def fallback(self):
        (self.work / ".agents/agents/opencode-explore").rename(
            self.base / "withheld-explore"
        )
        with self.server("missing-profile"):
            _, _, errors = self.delegate(
                "missing-profile", "explore", "Reply VERIFY_MISSING.", failing=True
            )
            require("Antigravity explore" in errors, "The missing profile did not fail the child")
        (self.work / f".opencode/plugins/{SERVER}").rename(
            self.base / "withheld-bridge"
        )
        config_path = self.work / "opencode.jsonc"
        sources = json.loads(
            self.command(
                "rollback-config", "opencode", "debug", "config", "--standalone"
            )
        )
        config = next(
            (
                source["info"]
                for source in sources
                if source["type"] == "document"
                and Path(source["path"]).resolve() == config_path
            ),
            None,
        )
        require(config is not None, "OpenCode did not load the project config")
        config.pop("plugins", None)
        config_path.write_text(json.dumps(config))
        with self.server("rollback"):
            agents = {
                agent["id"]: agent
                for agent in json.loads(self.cli("rollback-agents", "debug", "agents"))
            }
            require(
                all(
                    route in agents
                    and (agents[route].get("model") or {}).get("providerID") != "antigravity"
                    for route in ROUTES
                ),
                "Rollback did not restore OpenCode's own General and Explore",
            )
            require(
                SERVER not in self.cli("rollback-plugins", "plugin", "list"),
                "Bridge still listed",
            )

    def boundary(self):
        self.command(
            "bridge-boundaries",
            "node",
            str(SKILL / "scripts" / "boundary.mjs"),
            str(self.base),
        )

    def cancellation(self, server):
        parent = self.session("Verification: cancel")
        marker = f"after-interrupt-{secrets.token_hex(5)}.txt"
        running = marker.replace("after-interrupt-", "running-")
        shell = f"printf READY > {running}; sleep 16 && printf LATE > {marker}"
        prompt = (
            "Call subagent once with agent general. Delegate exactly this: Use run_command to run "
            f"`{shell}` and wait. Do not create either file by any other means. "
            "The OpenCode parent must not run the command or write files."
        )
        self.save(
            "cancel-prompt", self.api(f"/api/session/{parent}/prompt", {"text": prompt})
        )

        def running_shell():
            listing = subprocess.check_output(
                ["ps", "-axo", "pid=,command="], text=True
            )
            match = re.search(
                r"^\s*(\d+)\s+.* -c " + re.escape(shell) + "$", listing, re.MULTILINE
            )
            return int(match[1]) if match else None

        child = None
        try:
            shell_pid = wait_for(
                lambda: running_shell() if (self.work / running).exists() else None,
                "Delegated shell never reached its READY file",
            )
            self.save("cancel-running-process", {"pid": shell_pid, "command": shell})
        finally:
            children = self.api(f"/api/session?parentID={parent}")
            if children:
                child = children[0]["id"]
                # The Subagents tab interrupts the child session itself.
                interrupt = self.api(f"/api/session/{child}/interrupt", method="POST")
                self.save("interrupt", interrupt)
        require(child and interrupt.get("interrupted"), "OpenCode did not interrupt the child session")
        # Wait out the marker's scheduled write so a surviving child cannot pass.
        time.sleep(17)
        messages = self.api(f"/api/session/{child}/context")
        self.save("cancel-context", messages)
        state = {
            "server_alive": server.poll() is None,
            "started": (self.work / running).read_text(),
            "shell_alive": running_shell() == shell_pid,
            "late_write": (self.work / marker).exists(),
        }
        self.save("cancel-side-effect", state)
        require(
            state
            == {
                "server_alive": True,
                "started": "READY",
                "shell_alive": False,
                "late_write": False,
            },
            "Delegated command survived cancellation or the server went down",
        )


def completed_steps(events):
    return [
        event["step_update"]
        for event in events
        if event.get("step_update", {}).get("step_type") == "tool"
        and event["step_update"]["state"] == "DONE"
    ]


def main():
    parser = argparse.ArgumentParser(
        description="Verify the live OpenCode and Antigravity bridge."
    )
    parser.add_argument(
        "feature",
        choices=(
            "doctor",
            "setup",
            "delegation",
            "search",
            "conversations",
            "safeguards",
            "cancellation",
            "all",
        ),
    )
    parser.add_argument(
        "--model",
        default="opencode/big-pickle",
        help="OpenCode provider/model[#variant]",
    )
    parser.add_argument(
        "--evidence", type=Path, help="New directory outside the checkout for proof"
    )
    args = parser.parse_args()
    if args.evidence:
        evidence = args.evidence.resolve()
        if evidence.is_relative_to(REPO):
            parser.error("evidence must be outside the checkout")
        evidence.mkdir(mode=0o700)
    else:
        evidence = Path(tempfile.mkdtemp(prefix="verify-agy-evidence-")).resolve()
    print(f"Evidence: {evidence}", flush=True)
    lock = Path(tempfile.gettempdir()) / f"verify-opencode-agy-{os.getuid()}.lock"
    status = "failed"
    try:
        with lock.open("a") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise RuntimeError(
                    "Another bridge verification run owns the Antigravity profile"
                ) from error
            features = (
                "setup",
                "delegation",
                "search",
                "conversations",
                "safeguards",
                "cancellation",
            )
            selected = features if args.feature == "all" else (args.feature,)
            results = {}
            for feature in selected:
                try:
                    run_feature(feature, evidence, args.model)
                    results[feature] = "passed"
                    print(f"PASS {feature}", flush=True)
                except Exception as error:
                    results[feature] = str(error)
                    print(f"FAIL {feature}: {error}", file=sys.stderr)
            (evidence / "results.json").write_text(json.dumps(results, indent=2) + "\n")
            if all(result == "passed" for result in results.values()):
                status = "passed"
    except (Exception, KeyboardInterrupt) as error:
        print(f"FAIL {args.feature}: {error}", file=sys.stderr)
        return 1
    finally:
        (evidence / "summary.json").write_text(
            json.dumps({"feature": args.feature, "status": status}) + "\n"
        )
        print(f"Cleanup finished. Evidence retained at {evidence}.", flush=True)
    return 0 if status == "passed" else 1


def run_feature(feature, evidence, model):
    with tempfile.TemporaryDirectory(prefix="verify-agy-work-") as work:
        run = Verification(Path(work).resolve(), evidence / feature, model)
        turns = None
        with run.server("launch") as server:
            run.doctor()
            if feature == "conversations":
                turns = run.conversations()
            elif feature == "cancellation":
                run.cancellation(server)
            elif feature not in ("doctor", "setup"):
                getattr(run, feature)()
        if feature == "setup":
            run.setup()
        if feature == "safeguards":
            run.fallback()
        if turns:
            run.follow_ups(turns)


if __name__ == "__main__":
    sys.exit(main())
