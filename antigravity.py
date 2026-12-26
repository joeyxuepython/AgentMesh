"""Bundled Antigravity reviewer and stdio client for compatibility tests."""
import json
import os
import subprocess
import sys

from agentmesh import VERSION, decode_json, parse


class BridgeError(Exception):
    pass


def bridge_command():
    result = subprocess.run(["codex", "mcp", "get", "agy-agents", "--json"],
                            capture_output=True, text=True, check=True)
    config = json.loads(result.stdout)
    transport = config["transport"]
    if not config.get("enabled") or transport.get("type") != "stdio":
        raise BridgeError("Expected an enabled stdio bridge")
    if transport.get("env") or transport.get("cwd"):
        raise BridgeError("Custom bridge environment or working directory unsupported")
    allowed = config.get("enabled_tools")
    disabled = config.get("disabled_tools") or []
    for tool in ("agent_start", "agent_result", "agent_wait"):
        if tool in disabled or (allowed is not None and tool not in allowed):
            raise BridgeError("Required bridge tool disabled")
    return [transport["command"], *(transport.get("args") or [])]


class Client:
    def __init__(self, proc):
        self.proc = proc
        self.seq = 0

    def send(self, message):
        self.proc.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        self.proc.stdin.flush()

    def request(self, method, params):
        self.seq += 1
        self.send(dict(id=self.seq, method=method, params=params))
        for line in self.proc.stdout:
            msg = json.loads(line)
            if "method" in msg:
                if "id" in msg:
                    self.send(dict(id=msg["id"], error=dict(code=-32601, message="Unsupported")))
                continue
            if msg.get("id") != self.seq or "error" in msg:
                raise BridgeError("MCP request failed")
            return msg["result"]
        raise BridgeError("Bridge closed")

    def call(self, name, **arguments):
        result = self.request("tools/call", dict(name=name, arguments=arguments))
        if result.get("isError"):
            raise BridgeError(name)
        return json.loads(result["content"][0]["text"])

    def initialize(self):
        hello = self.request("initialize", dict(protocolVersion="2025-06-18",
            capabilities={}, clientInfo=dict(name="AgentMesh", version=VERSION)))
        if hello.get("protocolVersion") != "2025-06-18":
            raise BridgeError("Protocol version mismatch")
        self.send(dict(method="notifications/initialized"))

    def review(self, prompt):
        self.initialize()
        return review_worker(self, prompt, archive=False)


def review_worker(self, prompt, *, archive=True):
    worker = self.call("agent_start", prompt=prompt, cwd=os.getcwd(),
                       mode="plan", label="AgentMesh review")
    target = worker["agentId"]
    while True:
        workers = self.call("agent_result", agentIds=[target])["workers"]
        if len(workers) != 1 or workers[0]["agentId"] != target:
            raise BridgeError("Unexpected worker")
        state = workers[0]
        if state.get("pendingRequests") or state.get("error"):
            raise BridgeError("Review blocked")
        if state["done"]:
            if state["status"] != "completed":
                raise BridgeError("Incomplete review")
            if archive:
                self.call("agent_archive", agentId=target)
            parser = decode_json if prompt.startswith("AgentMesh discussion\n") else parse
            return parser(state["message"])
        self.call("agent_wait", agentIds=[target], timeoutSeconds=15)


def run(command, prompt):
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, encoding="utf8") as proc:
        try:
            return Client(proc).review(prompt)
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()


def bundled_review(prompt):
    from pathlib import Path
    from shared_core import SharedLink
    link = SharedLink(Path.cwd(), "codex")
    try:
        return review_worker(link, prompt)
    finally:
        link.close()


if __name__ == "__main__":
    try:
        print(json.dumps(bundled_review(sys.stdin.read())))
    except (OSError, BridgeError, KeyError, IndexError, TypeError):
        sys.exit(11)
    except ValueError:
        sys.exit(12)
