"""Smoke-test two real AgentMesh MCP servers with optional model calls."""
import argparse
from contextlib import contextmanager
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time

from antigravity import Client, BridgeError


@contextmanager
def connect(root, role, *, host=False, edit=False):
    with subprocess.Popen([sys.executable, str(Path(__file__).with_name("mesh.py").resolve()),
                           "--root", str(root), "--role", role, *(["--host"] if host else []),
                           *(["--edit"] if edit else [])],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True, encoding="utf8") as proc:
        try:
            client = Client(proc)
            client.initialize()
            yield client
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                proc.kill()


def check(root):
    with connect(root, "codex", host=True) as a, connect(root, "gemini", host=True) as b:
        token = secrets.token_hex(6)
        for sender, reader, server in [(a, b, "agy-agents"), (b, a, "codex-bridge")]:
            plan = sender.call("mesh_prepare", text=token)
            assert plan["server"] == server and plan["dispatched"] is False
            result = sender.call("mesh_record", task=plan["task"], text=token[::-1])
            reply = reader.call("mesh_read", after=result["id"] - 1)[0]
            assert reply["text"] == token[::-1]
        first = a.call("mesh_post", text=token)["id"]
        received = b.call("mesh_read", after=first-1)[0]
        assert received["text"] == token and received["sender"] == "codex"
        b.call("mesh_post", text=received["text"][::-1])
        reply = a.call("mesh_read", after=first)[0]
        assert reply["text"] == token[::-1] and reply["sender"] == "gemini"
        a.call("mesh_claim", paths=["calc.py"])
        try:
            b.call("mesh_claim", paths=["calc.py"])
        except BridgeError:
            pass
        else:
            raise AssertionError("Conflicting reservation accepted")
        b.call("mesh_claim", paths=["test_calc.py"])
        assert len(a.call("mesh_claims")) == 2
        a.call("mesh_release", paths=["calc.py"])
        b.call("mesh_release", paths=["test_calc.py"])
    with connect(root, "codex") as a:
        assert a.call("mesh_read", after=first)[0] == reply
    print("PASS: two-way MCP delivery, reservations, conflict rejection, restart")


def wait(peer):
    end = time.monotonic() + 150
    while time.monotonic() < end:
        state = peer.call("mesh_status")
        if state["pendingRequests"] or state["error"]:
            raise RuntimeError("Worker blocked or failed")
        if state["done"]:
            if state["status"] != "completed":
                raise RuntimeError("Unexpected terminal state")
            return state
        time.sleep(1)
    peer.call("mesh_interrupt")
    raise TimeoutError("Live test timed out")


def live(root, role):
    with connect(root, role) as peer:
        token = secrets.token_hex(5)
        start = peer.call("mesh_start", text=f"Remember {token}. Reply only READY. No tools.")
        assert "READY" in wait(peer)["message"]
        peer.call("mesh_send", text="Return only the remembered code. No tools.")
        reply = wait(peer)
        assert reply["threadId"] == start["threadId"] and token in reply["message"]
        peer.call("mesh_events", after=0)
        peer.call("mesh_finish")
        print(f"PASS: {role} to peer, same-thread recall and events")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", choices=["codex", "gemini", "both"],
                        help="Originating role. Uses live model quota.")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        check(root)
        if args.live:
            for role in (["codex", "gemini"] if args.live == "both" else [args.live]):
                live(root, role)
