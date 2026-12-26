"""Exercise actual FIFO connections without launching a model."""
from concurrent.futures import ThreadPoolExecutor
import fcntl
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from mesh import Mesh
from mesh_check import connect
from shared_core import BridgeError, CORE, SharedLink, runtime


class Policy(unittest.TestCase):
    def test_unified_defaults_and_nested_guard(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, AGENT_BRIDGE_DEPTH="0"):
            root = Path(d)
            with patch("shared_core.subprocess.Popen") as spawn:
                mesh = Mesh(root, "codex", root)
                self.assertIn("mesh_start", mesh.tools)
                self.assertNotIn("mesh_prepare", mesh.tools)
                mesh.call("mesh_post", {"text": "hello"})
                mesh.close()
                spawn.assert_not_called()
            with patch.dict(os.environ, AGENT_BRIDGE_DEPTH="1"):
                nested = Mesh(root, "gemini", root)
                self.assertNotIn("mesh_info", nested.tools)
                self.assertNotIn("mesh_start", nested.tools)
                with self.assertRaises(BridgeError):
                    SharedLink(root, "gemini")
                nested.close()


@unittest.skipUnless(CORE.is_file(), "Build the TypeScript core first")
class CoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        depth = patch.dict(os.environ, AGENT_BRIDGE_DEPTH="0")
        depth.start()
        self.addCleanup(depth.stop)

    def test_two_hosts(self):
        with connect(self.root, "codex") as a, connect(self.root, "gemini") as b:
            self.assertEqual(a.call("mesh_info")["corePid"], b.call("mesh_info")["corePid"])
            a.call("mesh_post", text="hello")
            self.assertEqual(b.call("mesh_read")[0]["text"], "hello")

    def test_race_isolation_abrupt_disconnect_and_restart(self):
        other = self.root / "other"
        other.mkdir()
        roles = ["codex", "gemini"] * 4
        with ThreadPoolExecutor(8) as pool:
            links = list(pool.map(lambda role: SharedLink(self.root, role), roles))
            for link in links:
                self.addCleanup(link.close)
            info = list(pool.map(lambda link: link.call("server_info"), links))
        pids = {r["corePid"] for r in info}
        self.assertEqual(len(pids), 1)
        self.assertEqual([r["backend"] for r in info], ["antigravity", "codex"] * 4)
        isolated = SharedLink(other, "codex")
        self.addCleanup(isolated.close)
        self.assertNotIn(isolated.call("server_info")["corePid"], pids)
        isolated.close()
        with self.assertRaises(BridgeError):
            links[0].call("not_a_tool", text="协作"*20000)
        self.assertIn(links[0].call("server_info")["corePid"], pids)
        for link in links[:-1]:
            link.close()
        # Drop both ends without a close frame, as on a host crash.
        lost = links[-1]
        os.close(lost.reader)
        os.close(lost.writer)
        lost.closed = True
        directory = runtime(self.root)
        self.assertEqual(directory.stat().st_mode & 0o077, 0)
        deadline = time.monotonic() + 15
        with (directory / "lock").open() as lock:
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() > deadline:
                        self.fail("Core did not exit")
                    time.sleep(.1)
        restart = SharedLink(self.root, "codex")
        self.addCleanup(restart.close)
        self.assertNotIn(restart.call("server_info")["corePid"], pids)
