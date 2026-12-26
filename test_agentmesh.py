import json
from pathlib import Path
import subprocess
import sys
import unittest

import agentmesh as mesh


def python(code):
    return {"command": [sys.executable, "-c", code]}


class TestMesh(unittest.TestCase):
    def test_merge(self):
        def result(level):
            row = dict(file="a", line=5, severity=level, message="fix  this")
            return python(f"print({json.dumps([row, row])!r})")
        report = mesh.run({"A": result("info"), "B": result("error")}, "patch", 5)
        self.assertEqual(report["findings"], [dict(file="a", line=5,
            severity="error", message="fix this", reviewers=["A", "B"])])

    def test_partial(self):
        report = mesh.run({"ok": python("print('[]')"), "missing": {"command": [
            "nonexistent-agentmesh-command"]}, "bad": python("print('{}')"),
            "crash": python("raise SystemExit(3)")}, "patch", 5)
        self.assertEqual(report["failures"], {"missing": "cannot launch command",
            "bad": "invalid review JSON", "crash": "exit 3"})
        self.assertIn("1/4 completed", mesh.render(report))

    def test_timeout(self):
        self.assertEqual(mesh.review(python("import time; time.sleep(10)"),
                                    "patch", 0.2), ([], "timeout"))

    def test_prompt(self):
        spec = python("import sys; assert sys.stdin.read().endswith('PATCH\\n你好'); print('[]')")
        self.assertEqual(mesh.review(spec, "你好", 5), ([], None))

    def test_invalid(self):
        for raw in ["null", "[1]", "[{}]", "bad", '[{"file":"x","line":true,'
                    '"severity":"info","message":"a"}]']:
            with self.assertRaises(ValueError):
                mesh.parse(raw)

    def test_config(self):
        mesh.validate(json.loads(Path("reviewers.json").read_text()))
        for bad in [{}, [], {"agent": {"command": "shell string"}}]:
            with self.assertRaises(ValueError):
                mesh.validate(bad)

    def test_size(self):
        for patch in [" ", "x" * (mesh.LIMIT + 1)]:
            with self.assertRaises(ValueError):
                mesh.run({"test": python("print('[]')")}, patch, 5)

    def test_demo(self):
        for level, expected in [("warning", 1), ("error", 0)]:
            p = subprocess.run([sys.executable, "agentmesh.py", "--demo",
                                "--json", "--fail-on", level], capture_output=True)
            self.assertEqual(p.returncode, expected)
            rows = json.loads(p.stdout)["findings"]
            self.assertEqual([(r["file"], r["line"]) for r in rows],
                             [("orders.py", 2), ("util.py", 1)])
            self.assertEqual(rows[1]["reviewers"], ["debug", "style"])
