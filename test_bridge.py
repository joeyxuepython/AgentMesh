import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import subprocess

import agentmesh
import antigravity

SERVER = """
import json, sys
state = sys.argv[1]
waiting = True
for line in sys.stdin:
    req = json.loads(line)
    if req["method"] == "notifications/initialized":
        continue
    if req["method"] == "initialize":
        result = {"protocolVersion":"2025-06-18"}
    else:
        name = req["params"]["name"]
        args = req["params"]["arguments"]
        if name == "agent_start":
            assert args["mode"] == "plan" and args["prompt"] in ("sample", "AgentMesh discussion\\nexample")
            value = {"agentId":"a"}
        elif name == "agent_wait":
            waiting = False
            value = {}
        else:
            assert name == "agent_result" and args["agentIds"] == ["a"]
            value = {"workers":[dict(agentId="b" if state=="wrong" else "a",
                done=not waiting, status="completed",
                pendingRequests=[1] if state=="blocked" else [],
                message="oops" if state=="bad" else "{}" if state=="discussion" else "[]")]}
        result = {"content":[{"type":"text","text":json.dumps(value)}]}
    print(json.dumps({"jsonrpc":"2.0","method":"notifications/message"}))
    print(json.dumps({"jsonrpc":"2.0","id":req["id"],"result":result}),flush=True)
"""


class BridgeTests(unittest.TestCase):
    def test_roundtrip(self):
        self.assertEqual(antigravity.run([sys.executable, "-c", SERVER, "ok"], "sample"), [])

    def test_reject_wrong_worker_and_pending_approval(self):
        for case in ("wrong", "blocked"):
            with self.assertRaises(antigravity.BridgeError):
                antigravity.run([sys.executable, "-c", SERVER, case], "sample")

    def test_discussion_object(self):
        self.assertEqual(antigravity.run([sys.executable, "-c", SERVER, "discussion"],
                                         "AgentMesh discussion\nexample"), {})

    def test_bad_payload(self):
        with self.assertRaises(ValueError):
            antigravity.run([sys.executable, "-c", SERVER, "bad"], "sample")

    def test_disabled_bridge(self):
        response = subprocess.CompletedProcess([], 0, '{"enabled":false,"transport":{}}')
        with patch("subprocess.run", return_value=response):
            with self.assertRaises(antigravity.BridgeError):
                antigravity.bridge_command()

    def test_html_escape(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "review.html"
            report = dict(reviewers=["</script><script>bad()</script>"], failures={}, findings=[])
            agentmesh.write_html(path, report)
            html = path.read_text()
            self.assertNotIn("<script>bad()", html)
            data = html.split('type="application/json">')[1].split("</script>")[0]
            self.assertEqual(json.loads(data)["reviewers"], report["reviewers"])
            with self.assertRaises(FileExistsError):
                agentmesh.write_html(path, report)
