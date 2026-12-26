import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import agentmesh
import discussion as d


class DiscussionTests(unittest.TestCase):
    def simulate(self, votes, failure=False):
        def invoke(spec, request, timeout, parser):
            data = json.loads(request.split("\nDATA\n")[1])
            stage, history = data["stage"], data["history"]
            name = data["speaker"]
            self.assertEqual(len(history), {"opening": 0, "challenge": 1, "final": 2}[stage])
            for item in history:
                self.assertEqual(set(item["turns"]), set(votes))
                self.assertEqual(item["turns"][data["peer"]][next(iter(d.FIELDS[item["stage"]]))],
                                 data["peer"])
            if failure and name == "B" and stage == "challenge":
                return [], "timeout"
            turn = {key: name for key in d.FIELDS[stage]}
            if stage == "final":
                turn["verdict"] = votes[name]
            return parser(json.dumps(turn)), None
        return d.run({n: {} for n in votes}, "topic", 3, 1, invoke)

    def test_history_and_verdicts(self):
        for vote, outcome in [("agree", "both report agreement"),
                              ("disagree", "disputed"), ("uncertain", "uncertain")]:
            self.assertEqual(self.simulate({"A": "agree", "B": vote})["outcome"], outcome)

    def test_partial(self):
        report = self.simulate({"A": "agree", "B": "agree"}, True)
        self.assertEqual(report["outcome"], "incomplete")
        self.assertEqual(report["failures"], {"B": "timeout"})
        self.assertEqual(list(report["rounds"][-1]["turns"]), ["A"])
        self.assertEqual(len(report["rounds"]), 2)

    def test_invalid(self):
        for raw in ["[]", "{}", "oops", '{"position":"x","evidence":" "}',
                    json.dumps(dict(position="x"*1201, evidence="ok"))]:
            with self.assertRaises(ValueError):
                d.parse_turn(raw, "opening")
        for config, topic, rounds in [({}, "x", 3), (d.demo_config(), " ", 3),
                                     (d.demo_config(), "x", 2), (d.demo_config(), "x", 7)]:
            with self.assertRaises(ValueError):
                d.run(config, topic, rounds, 1, agentmesh.invoke)

    def test_demo_and_html(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "out.html"
            result = subprocess.run([sys.executable, "agentmesh.py", "--demo", "--discuss",
                                     "-", "--rounds", "4", "--json", "--html", str(path)],
                                    input="你好<script>alert(1)</script>".encode(),
                                    capture_output=True, check=True)
            report = json.loads(result.stdout)
            self.assertEqual(len(report["rounds"]), 4)
            self.assertEqual(report["outcome"], "disputed")
            self.assertIn("你好&lt;script&gt;", path.read_text())
            with self.assertRaises(FileExistsError):
                d.write_html(path, report)

    def test_malformed_command(self):
        config = d.demo_config()
        config["offline-A"] = {"command": [sys.executable, "-c", "print('[]')"]}
        report = d.run(config, "retry?", 3, 5, agentmesh.invoke)
        self.assertEqual(report["failures"], {"offline-A": "invalid discussion JSON"})
        self.assertEqual(len(report["rounds"]), 1)
