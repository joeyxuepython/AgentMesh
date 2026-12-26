import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from mesh import Mesh, handle
from mesh_check import check
from mesh_link import BridgeError, Link


class Fake:
    def __init__(self, *args):
        self.calls = []
        self.state = dict(agentId="a", threadId="t", done=False, pendingRequests=[], message="")

    def call(self, name, **args):
        self.calls.append((name, args))
        if name == "agent_result":
            return {"workers": [self.state]}
        return self.state

    def close(self):
        pass


class MeshTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        for mock in (patch.dict(os.environ, AGENT_BRIDGE_DEPTH="0"), patch("mesh.Link", Fake)):
            mock.start()
            self.addCleanup(mock.stop)

    def mesh(self, role="codex", **kwargs):
        kwargs.setdefault("standalone", True)
        m = Mesh(self.root, role, self.root, **kwargs)
        self.addCleanup(m.close)
        return m

    def test_stdio(self):
        check(self.root)

    def test_protocol(self):
        m = self.mesh()
        def request(method, **params):
            return handle(m, dict(id=1, jsonrpc="2.0", method=method, params=params))
        self.assertEqual(request("initialize")["result"]["serverInfo"]["version"], "0.6.0")
        self.assertIn("mesh_post", [t["name"] for t in request("tools/list")["result"]["tools"]])
        self.assertEqual(request("bad")["error"]["code"], -32601)
        for name, args in [("mesh_read", {"after": True}), ("mesh_post", {"text": " "}),
                           ("mesh_start", {"text": "hi", "sandbox": "full"}),
                           ("mesh_claim", {"paths": []}), ("mesh_approve", {})]:
            self.assertTrue(request("tools/call", name=name, arguments=args)["result"]["isError"])
        self.assertIsNone(handle(m, dict(jsonrpc="2.0", method="notifications/initialized")))

    def test_followup_saves_unpolled_answer(self):
        for op in ("mesh_send", "mesh_steer"):
            with self.subTest(op=op):
                m = self.mesh()
                before = len(m.store.read())
                m.call("mesh_start", dict(text="Q1"))
                m.link.state.update(done=True, message="A1")
                m.call(op, dict(text="Q2"))
                m.link.state.update(done=True, message="A2")
                m.call("mesh_status", {})
                m.call("mesh_finish", {})
                self.assertEqual([e["text"] for e in m.store.read()[before:]],
                                 ["Q1", "A1", "Q2", "A2"])
                m.close()

    def test_repeat_answers_and_duplicate_polls(self):
        m = self.mesh()
        m.call("mesh_start", dict(text="one"))
        m.link.state.update(done=True, message="same")
        m.call("mesh_status", {})
        m.call("mesh_status", {})
        m.call("mesh_send", dict(text="two"))
        m.call("mesh_finish", {})
        self.assertEqual([e["text"] for e in m.store.read()], ["one", "same", "two", "same"])

    def test_unverified_result_stops_followup(self):
        m = self.mesh()
        m.call("mesh_start", dict(text="one"))
        m.link.state.update(agentId="wrong", done=True, message="wrong")
        with self.assertRaises(BridgeError):
            m.call("mesh_send", dict(text="two"))
        self.assertEqual([e["text"] for e in m.store.read()], ["one"])
        self.assertEqual(m.remaining, 11)

    def test_recovery_checks_lock_and_id(self):
        a = self.mesh(edit=True)
        a.call("mesh_start", dict(text="edit", paths=["a.py"]))
        a.store.claim("gemini-worker", ["b.py"])
        a.store.claim("codex", ["c.py"])
        b = self.mesh()
        with self.assertRaises(ValueError):
            b.recover("t")
        a.close()
        for wrong in ("other", "orphan"):
            with self.assertRaises(ValueError):
                b.recover(wrong)
        self.assertTrue(a.saved.exists())
        self.assertEqual(len(b.store.claims()), 3)
        self.assertEqual(b.recover("t"), 1)
        self.assertEqual(b.store.claims(), {"b.py": "gemini-worker", "c.py": "codex"})
        self.assertFalse(a.saved.exists())

    def test_orphan_recovery_cli(self):
        import subprocess
        m = self.mesh()
        m.store.claim(m.owner, ["lost.py"])
        with self.assertRaises(ValueError):
            m.call("mesh_start", dict(text="new"))
        result = subprocess.run([sys.executable, "mesh.py", "--role", "codex",
                                 "--root", str(self.root), "--recover-worker", "orphan"],
                                capture_output=True, text=True, check=True)
        self.assertIn('"released": 1', result.stdout)
        self.assertFalse(m.store.claims())

    def test_changed_path_cleanup(self):
        m = self.mesh(edit=True)
        m.call("mesh_start", dict(text="edit", paths=["a.py"]))
        (self.root / "a.py").symlink_to(self.root.parent / "outside")
        m.link.state.update(done=True)
        m.call("mesh_finish", {})
        self.assertFalse(m.store.claims())

    def test_thread(self):
        a = self.mesh(edit=True)
        a.call("mesh_start", dict(text="Write tests", paths=["test_calc.py"]))
        self.assertEqual(a.link.calls[0][1]["mode"], "accept-edits")
        for op in ("send", "steer"):
            a.call("mesh_"+op, dict(text="Also cover zero"))
            self.assertIn("test_calc.py", a.link.calls[-1][1]["prompt"])
        a.call("mesh_events", dict(after=2))
        self.assertEqual(a.link.calls[-1][1]["afterSeq"], 2)
        with self.assertRaises(ValueError):
            a.call("mesh_finish", {})
        a.call("mesh_interrupt", {})
        self.assertEqual(a.link.calls[-1][0], "agent_interrupt")
        a.link.state.update(done=True, message="ok")
        a.call("mesh_status", {})
        a.call("mesh_finish", {})
        self.assertEqual(a.store.claims(), {})
        self.assertEqual([e["text"] for e in a.store.read() if e["sender"] == "gemini"], ["ok"])
        self.assertFalse(a.saved.exists())

    def test_lock_resume(self):
        a, b = self.mesh("gemini"), self.mesh("gemini")
        a.call("mesh_start", {"text": "hi"})
        self.assertEqual(a.link.calls[0][1]["sandbox"], "read-only")
        with self.assertRaises(ValueError):
            b.call("mesh_resume", {})
        a.close()
        b.call("mesh_resume", {})
        self.assertEqual(b.link.calls[0][1]["threadId"], "t")
        self.assertEqual(b.link.calls[0][0], "agent_resume")

    def test_budget_and_recursion(self):
        m = self.mesh(budget=1)
        m.call("mesh_start", dict(text="hello"))
        with self.assertRaises(ValueError):
            m.call("mesh_send", dict(text="again"))
        with patch.dict(os.environ, AGENT_BRIDGE_DEPTH="1"):
            child = self.mesh("gemini")
            with self.assertRaises(ValueError):
                child.call("mesh_start", dict(text="no"))
            child.call("mesh_post", dict(text="ready"))

    def test_case_aliases(self):
        store = self.mesh().store
        store.claim("codex", ["README.md"])
        if store._ignore_case:
            with self.assertRaises(ValueError):
                store.claim("gemini", ["readme.md"])
            store.release("codex", ["Readme.md"])
            self.assertFalse(store.claims())
        else:
            store.claim("gemini", ["readme.md"])
            self.assertEqual(len(store.claims()), 2)

    def test_single_approval_is_scoped_to_unified_codex(self):
        for m in (self.mesh(), self.mesh("gemini", standalone=False)):
            self.assertNotIn("mesh_approve_once", m.tools)
        with patch.dict(os.environ, AGENT_BRIDGE_DEPTH="1"):
            self.assertNotIn("mesh_approve_once", self.mesh(standalone=False).tools)
        m = self.mesh(standalone=False)
        with patch("mesh.SharedLink", Fake):
            m.call("mesh_start", dict(text="read"))
        m.link.state["pendingRequests"] = [dict(requestId="one", method="session/request_permission",
                                                params=dict(toolCall=dict(toolCallId="call")))]
        for req, call in (("other", "call"), ("one", "wrong")):
            with self.assertRaises(ValueError):
                m.call("mesh_approve_once", dict(request=req, toolCallId=call))
        m.call("mesh_approve_once", dict(request="one", toolCallId="call"))
        self.assertEqual(m.link.calls[-1], ("agent_approve_once",
                         dict(agentId="a", requestId="one", toolCallId="call")))

    def test_policy(self):
        m = self.mesh()
        with self.assertRaises(ValueError):
            m.call("mesh_start", dict(text="write", paths=["a.py"]))
        self.assertFalse(m.store.claims())
        m.call("mesh_start", dict(text="read"))
        self.assertEqual(m.link.calls[0][1]["mode"], "plan")
        m.link.state["pendingRequests"] = [{"requestId": "one"}]
        with self.assertRaises(ValueError):
            m.call("mesh_decline", dict(request="other"))
        m.call("mesh_decline", dict(request="one"))
        self.assertEqual(m.link.calls[-1][1]["decision"], "decline")

    def test_dead_bridge_and_bad_message(self):
        m = self.mesh(edit=True)
        m.call("mesh_start", dict(text="edit", paths=["one.py"]))
        m.link.closed = True
        with patch.object(m.link, "call", side_effect=BridgeError("Bridge closed")):
            with self.assertRaises(BridgeError):
                m.call("mesh_status", {})
        self.assertIsNone(m.link)
        self.assertTrue(m.saved.exists())
        m.call("mesh_resume", {})
        m.link.state.update(done=True, message=" \x00 ")
        m.call("mesh_finish", {})
        self.assertFalse(m.store.claims())

    def test_link(self):
        # Exercise real stdio framing without requiring Node or credentials.
        script = self.root / "stub.py"
        script.write_text("""import sys,json
for line in sys.stdin:
    msg=json.loads(line)
    if "id" not in msg: continue
    result={"protocolVersion":"2025-06-18"} if msg["method"]=="initialize" else {
        "content":[{"text":json.dumps(msg["params"])}]}
    print(json.dumps(dict(id=msg["id"],jsonrpc="2.0",result=result)),flush=True)
""")
        import subprocess
        popen = subprocess.Popen
        def spawn(cmd, **kw):
            return popen([sys.executable, cmd[1]], **kw)
        with patch("mesh_link.subprocess.Popen", spawn):
            link = Link(self.root, script)
            try:
                for n in range(2):
                    self.assertEqual(link.call("probe", i=n)["arguments"]["i"], n)
            finally:
                link.close()
            self.assertIsNotNone(link.proc.poll())


class HostTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        env = patch.dict(os.environ, AGENT_BRIDGE_DEPTH="0")
        env.start()
        self.addCleanup(env.stop)

    def host(self, role="codex", **kwargs):
        m = Mesh(self.root, role, self.root, host=True, **kwargs)
        self.addCleanup(m.close)
        return m

    @patch("subprocess.Popen", side_effect=AssertionError("unexpected child process"))
    @patch("mesh.Link", side_effect=AssertionError("unexpected bridge"))
    def test_host_round_trips(self, link, popen):
        for role, peer, server, policy in [
            ("codex", "gemini", "agy-agents", {"mode": "plan"}),
            ("gemini", "codex", "codex-bridge", {"sandbox": "read-only"}),
        ]:
            m = self.host(role)
            self.assertNotIn("mesh_start", m.tools)
            with self.assertRaises(ValueError):
                m.call("mesh_resume", {})
            plan = m.call("mesh_prepare", {"text": "ping"})
            self.assertFalse(plan["dispatched"])
            self.assertEqual(plan["server"], server)
            self.assertEqual(plan["tool"], "agent_start")
            self.assertEqual(plan["arguments"], dict(cwd=str(self.root.resolve()),
                prompt="Read only. Do not modify files.\nDo not dispatch other agents.\nping",
                watchdogSeconds=180, **policy))
            reply = {"task": plan["task"], "text": "pong"}
            with self.assertRaises(ValueError):
                self.host(peer).call("mesh_record", reply)
            result = m.call("mesh_record", reply)
            self.assertEqual(self.host(role).call("mesh_record", reply), result)
            with self.assertRaises(ValueError):
                m.call("mesh_record", dict(reply, text="different"))
            rows = m.call("mesh_read", {"after": plan["task"]})
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["sender"], peer)
            self.assertEqual(rows[0]["text"], "pong")
        link.assert_not_called()
        popen.assert_not_called()

    def test_edit_scope(self):
        for role, key, mode in [("gemini", "sandbox", "workspace-write"),
                                ("codex", "mode", "accept-edits")]:
            m = self.host(role, edit=True, budget=1)
            files = {"paths": ["a.py"]}
            args = dict(files, text="edit")
            with self.assertRaises(ValueError):
                m.call("mesh_prepare", args)
            m.call("mesh_claim", files)
            with self.assertRaises(ValueError):
                self.host(role).call("mesh_prepare", args)
            plan = m.call("mesh_prepare", args)
            self.assertEqual(plan["arguments"][key], mode)
            self.assertIn("a.py", plan["arguments"]["prompt"])
            with self.assertRaises(ValueError):
                m.call("mesh_prepare", args)
            m.call("mesh_release", files)

    def test_nested_host(self):
        with patch.dict(os.environ, AGENT_BRIDGE_DEPTH="1"):
            m = self.host()
            for name in ("mesh_prepare", "mesh_record", "mesh_start"):
                self.assertNotIn(name, m.tools)
