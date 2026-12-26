"""Integration tests for two-way MCP handshake and persistence across restarts."""
from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from antigravity import BridgeError
from mesh_check import connect


class TestHandshake(unittest.TestCase):
    def test_two_way_question_and_decision_persist_across_restart(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            # Session 1: real two-way question & decision exchange across two MCP servers.
            with connect(root, "codex") as codex, connect(root, "gemini") as gemini:
                q1_text = "Should mesh_release stay idempotent on unclaimed paths?"
                q1_id = codex.call("mesh_post", text=q1_text, kind="question")["id"]

                seen_by_gemini = gemini.call("mesh_read", after=0)
                self.assertEqual(
                    seen_by_gemini,
                    [
                        {
                            "id": q1_id,
                            "sender": "codex",
                            "recipient": "gemini",
                            "text": q1_text,
                            "kind": "question",
                        }
                    ],
                )

                q2_text = "Confirm: keep foreign-owner conflicts atomic and raise ValueError?"
                q2_id = gemini.call("mesh_post", text=q2_text, kind="question")["id"]
                self.assertGreater(q2_id, q1_id)

                seen_by_codex = codex.call("mesh_read", after=q1_id)
                self.assertEqual(
                    seen_by_codex,
                    [
                        {
                            "id": q2_id,
                            "sender": "gemini",
                            "recipient": "codex",
                            "text": q2_text,
                            "kind": "question",
                        }
                    ],
                )

                d1_text = "Decision: idempotent unclaimed release, atomic ValueError on foreign owner."
                d1_id = codex.call("mesh_post", text=d1_text, kind="decision")["id"]
                self.assertGreater(d1_id, q2_id)

                d1_seen = gemini.call("mesh_read", after=q2_id)
                self.assertEqual(len(d1_seen), 1)
                self.assertEqual(d1_seen[0]["id"], d1_id)
                self.assertEqual(d1_seen[0]["kind"], "decision")
                self.assertEqual(d1_seen[0]["text"], d1_text)

                d2_text = "Decision confirmed by gemini; mailbox and store aligned."
                d2_id = gemini.call("mesh_post", text=d2_text, kind="decision")["id"]
                self.assertGreater(d2_id, d1_id)

                d2_seen = codex.call("mesh_read", after=d1_id)
                self.assertEqual(
                    d2_seen,
                    [
                        {
                            "id": d2_id,
                            "sender": "gemini",
                            "recipient": "codex",
                            "text": d2_text,
                            "kind": "decision",
                        }
                    ],
                )

            expected_timeline = [
                {
                    "id": q1_id,
                    "sender": "codex",
                    "recipient": "gemini",
                    "text": q1_text,
                    "kind": "question",
                },
                {
                    "id": q2_id,
                    "sender": "gemini",
                    "recipient": "codex",
                    "text": q2_text,
                    "kind": "question",
                },
                {
                    "id": d1_id,
                    "sender": "codex",
                    "recipient": "gemini",
                    "text": d1_text,
                    "kind": "decision",
                },
                {
                    "id": d2_id,
                    "sender": "gemini",
                    "recipient": "codex",
                    "text": d2_text,
                    "kind": "decision",
                },
            ]

            # Session 2: restart both MCP servers and verify full timeline + cursor continuity.
            with connect(root, "codex") as codex, connect(root, "gemini") as gemini:
                self.assertEqual(codex.call("mesh_read", after=0), expected_timeline)
                self.assertEqual(gemini.call("mesh_read", after=0), expected_timeline)
                self.assertEqual(codex.call("mesh_read", after=q2_id), expected_timeline[2:])

                followup_text = "Post-restart verification message."
                followup_id = gemini.call("mesh_post", text=followup_text, kind="message")["id"]
                self.assertEqual(followup_id, d2_id + 1)
                self.assertEqual(
                    codex.call("mesh_read", after=d2_id),
                    [
                        {
                            "id": followup_id,
                            "sender": "gemini",
                            "recipient": "codex",
                            "text": followup_text,
                            "kind": "message",
                        }
                    ],
                )

    def test_reservations_persist_across_restart_and_block_peer(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            with connect(root, "codex") as codex, connect(root, "gemini") as gemini:
                codex.call("mesh_claim", paths=["module.py"])
                with self.assertRaises(BridgeError):
                    gemini.call("mesh_claim", paths=["module.py", "other.py"])
                gemini.call("mesh_claim", paths=["test_module.py"])
                self.assertEqual(
                    codex.call("mesh_claims"),
                    {"module.py": "codex", "test_module.py": "gemini"},
                )

            # After restarting both MCP servers, claims and conflict protection persist.
            with connect(root, "codex") as codex, connect(root, "gemini") as gemini:
                self.assertEqual(
                    gemini.call("mesh_claims"),
                    {"module.py": "codex", "test_module.py": "gemini"},
                )
                with self.assertRaises(BridgeError):
                    gemini.call("mesh_claim", paths=["module.py"])
                codex.call("mesh_release", paths=["module.py"])
                gemini.call("mesh_claim", paths=["module.py"])
                self.assertEqual(
                    codex.call("mesh_claims"),
                    {"module.py": "gemini", "test_module.py": "gemini"},
                )
                gemini.call("mesh_release", paths=["module.py", "test_module.py"])
                self.assertEqual(codex.call("mesh_claims"), {})


if __name__ == "__main__":
    unittest.main()
