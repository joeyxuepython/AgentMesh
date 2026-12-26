"""Unit and concurrency tests for mesh_store.Store."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import multiprocessing
import os
from pathlib import Path
import tempfile
import threading
import unittest

from mesh_store import MAX_TEXT_BYTES, Store


def _mp_init_and_post(root_str: str, worker_id: int, count: int) -> list[int]:
    store = Store(Path(root_str))
    ids = []
    for i in range(count):
        ids.append(store.post(f"proc-{worker_id}", "all", f"msg-{worker_id}-{i}"))
    return ids


def _mp_race_claim(
    root_str: str,
    owner: str,
    paths: list[str],
    ready_queue: multiprocessing.Queue,
    start_event: multiprocessing.Event,
    result_queue: multiprocessing.Queue,
) -> None:
    store = Store(Path(root_str))
    ready_queue.put(owner)
    start_event.wait(timeout=10)
    try:
        store.claim(owner, paths)
        result_queue.put((owner, "ok", None))
    except ValueError as exc:
        result_queue.put((owner, "conflict", str(exc)))
    except Exception as exc:  # pragma: no cover - should never happen
        result_queue.put((owner, "error", f"{type(exc).__name__}: {exc}"))


class TestMeshStore(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_init_creates_state_dir_and_validates_root(self) -> None:
        store = Store(self.root)
        self.assertTrue((self.root / ".agentmesh").is_dir())
        self.assertTrue((self.root / ".agentmesh" / "store.db").is_file())
        self.assertEqual(store.read(), [])
        self.assertEqual(store.claims(), {})

        missing = self.root / "does-not-exist"
        with self.assertRaises(ValueError):
            Store(missing)

        file_path = self.root / "not_a_dir.txt"
        file_path.write_text("x", encoding="utf-8")
        with self.assertRaises(ValueError):
            Store(file_path)

        with self.assertRaises(ValueError):
            Store("")  # type: ignore[arg-type]

    def test_init_rejects_symlink_state_dir_and_db(self) -> None:
        with tempfile.TemporaryDirectory() as other:
            proj = self.root / "proj1"
            proj.mkdir()
            os.symlink(other, proj / ".agentmesh")
            with self.assertRaises(ValueError):
                Store(proj)

            proj2 = self.root / "proj2"
            (proj2 / ".agentmesh").mkdir(parents=True)
            outside_db = Path(other) / "evil.db"
            outside_db.write_bytes(b"")
            os.symlink(outside_db, proj2 / ".agentmesh" / "store.db")
            with self.assertRaises(ValueError):
                Store(proj2)

    def test_post_read_timeline_pagination_and_persistence(self) -> None:
        store = Store(self.root)
        id1 = store.post("codex", "gemini", "Drafting CLI entrypoint")
        id2 = store.post("gemini", "codex", "Use WAL mode + BEGIN IMMEDIATE", kind="decision")
        id3 = store.post("codex", "all", "Should release be idempotent?", kind="open_question")
        id4 = store.post("gemini", "codex", "你好，支持 Unicode\n第二行", kind="message")

        self.assertEqual([id1, id2, id3, id4], [1, 2, 3, 4])

        # Reopen from disk to confirm persistence.
        reopened = Store(self.root)
        entries = reopened.read()
        self.assertEqual(
            entries,
            [
                {"id": 1, "sender": "codex", "recipient": "gemini", "text": "Drafting CLI entrypoint", "kind": "message"},
                {"id": 2, "sender": "gemini", "recipient": "codex", "text": "Use WAL mode + BEGIN IMMEDIATE", "kind": "decision"},
                {"id": 3, "sender": "codex", "recipient": "all", "text": "Should release be idempotent?", "kind": "open_question"},
                {"id": 4, "sender": "gemini", "recipient": "codex", "text": "你好，支持 Unicode\n第二行", "kind": "message"},
            ],
        )

        # Pagination via after + limit.
        page1 = reopened.read(after=0, limit=2)
        page2 = reopened.read(after=page1[-1]["id"], limit=2)
        page3 = reopened.read(after=page2[-1]["id"], limit=2)
        self.assertEqual([r["id"] for r in page1], [1, 2])
        self.assertEqual([r["id"] for r in page2], [3, 4])
        self.assertEqual(page3, [])

    def test_post_and_read_validation(self) -> None:
        store = Store(self.root)
        invalid_posts = [
            ("", "gemini", "hi", "message"),
            ("   ", "gemini", "hi", "message"),
            (" codex", "gemini", "hi", "message"),
            ("codex\n", "gemini", "hi", "message"),
            ("codex", "", "hi", "message"),
            ("codex", "gemini", "", "message"),
            ("codex", "gemini", "   \n\t ", "message"),
            ("codex", "gemini", "bad\0text", "message"),
            ("codex", "gemini", "x" * (MAX_TEXT_BYTES + 1), "message"),
            ("codex", "gemini", "hi", ""),
            ("codex", "gemini", "hi", "bad\0kind"),
            (123, "gemini", "hi", "message"),
            ("codex", None, "hi", "message"),
            ("codex", "gemini", "\ud800", "message"),
        ]
        for args in invalid_posts:
            with self.assertRaises(ValueError, msg=f"Expected ValueError for {args!r}"):
                store.post(*args)  # type: ignore[arg-type]

        for bad_after, bad_limit in [
            (-1, 10),
            (True, 10),
            ("0", 10),
            (0, 0),
            (0, -5),
            (0, False),
            (0, 1.5),
        ]:
            with self.assertRaises(ValueError):
                store.read(after=bad_after, limit=bad_limit)  # type: ignore[arg-type]

        self.assertEqual(store.read(), [])

    def test_claim_release_same_owner_and_atomic_conflicts(self) -> None:
        store = Store(self.root)
        store.claim("codex", ["src/app.py", "./src/util.py", "src//app.py"])
        self.assertEqual(
            store.claims(),
            {"src/app.py": "codex", "src/util.py": "codex"},
        )

        # Same owner can re-claim and expand atomically.
        store.claim("codex", ["src/app.py", "README.md"])
        self.assertEqual(
            store.claims(),
            {"README.md": "codex", "src/app.py": "codex", "src/util.py": "codex"},
        )

        # Different owner claiming a batch with one conflicting path must fail all-or-nothing.
        with self.assertRaises(ValueError):
            store.claim("gemini", ["new_file.py", "src/app.py", "another.py"])
        self.assertNotIn("new_file.py", store.claims())
        self.assertNotIn("another.py", store.claims())

        # Different owner can claim disjoint paths.
        store.claim("gemini", ["mesh_store.py", "test_mesh_store.py"])
        self.assertEqual(store.claims()["mesh_store.py"], "gemini")

        # Releasing another owner's path fails atomically without releasing own paths.
        with self.assertRaises(ValueError):
            store.release("gemini", ["mesh_store.py", "src/app.py"])
        self.assertEqual(store.claims()["mesh_store.py"], "gemini")
        self.assertEqual(store.claims()["src/app.py"], "codex")

        # Valid release frees paths so another owner can claim them.
        store.release("codex", ["./src/app.py", "unclaimed.py"])
        self.assertNotIn("src/app.py", store.claims())
        store.claim("gemini", ["src/app.py"])
        self.assertEqual(store.claims()["src/app.py"], "gemini")

        # Reopen confirms claim persistence.
        self.assertEqual(Store(self.root).claims()["src/app.py"], "gemini")

    def test_large_batch_claims_and_wal_mode(self) -> None:
        from contextlib import closing
        import sqlite3

        with Store(self.root) as store:
            with closing(sqlite3.connect(store.db_path)) as conn:
                mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            self.assertEqual(mode.lower(), "wal")

            batch = [f"files/f_{i:04d}.py" for i in range(600)]
            store.claim("codex", batch)
            self.assertEqual(len(store.claims()), 600)
            with self.assertRaises(ValueError):
                store.claim("gemini", ["files/new.py", "files/f_0599.py"])
            self.assertNotIn("files/new.py", store.claims())
            store.release("codex", batch)
            self.assertEqual(store.claims(), {})

    def test_path_validation_rejects_absolute_escaping_and_reserved(self) -> None:
        store = Store(self.root)
        bad_paths = [
            "",
            "   ",
            ".",
            "./",
            "./.",
            "sub/.",
            "sub/",
            "sub\\dir\\",
            "/etc/passwd",
            "/",
            "\\etc\\passwd",
            "\\\\server\\share\\file.py",
            "C:/Windows/win.ini",
            "C:\\Windows\\win.ini",
            "c:relative_drive.py",
            "..",
            "../outside.py",
            "a/../../outside.py",
            f"../{self.root.name}/inside.py",
            "..\\outside.py",
            ".git",
            ".git/config",
            ".GIT/HEAD",
            ".git/../ok.py",
            "sub/.git/config",
            ".git\\HEAD",
            ".agentmesh",
            ".agentmesh/store.db",
            ".AgentMesh/store.db",
            ".agentmesh/../ok.py",
            "sub/.agentmesh/store.db",
            "bad\0path.py",
            "bad\npath.py",
        ]
        for bad in bad_paths:
            with self.assertRaises(ValueError, msg=f"Expected rejection for {bad!r}"):
                store.claim("codex", ["valid.py", bad])
            with self.assertRaises(ValueError, msg=f"Expected release rejection for {bad!r}"):
                store.release("codex", [bad])

        # All-or-nothing: valid.py must never have been claimed.
        self.assertEqual(store.claims(), {})

        # Legitimate dotfiles (.gitignore, .github/workflows/ci.yml) remain allowed.
        store.claim("codex", [".gitignore", ".github/workflows/ci.yml"])
        self.assertEqual(
            store.claims(),
            {".github/workflows/ci.yml": "codex", ".gitignore": "codex"},
        )

        # Reject non-iterable / bare string / empty paths list / bad owner.
        for bad_paths_arg in ["a.py", b"a.py", [], [123], None]:
            with self.assertRaises(ValueError):
                store.claim("codex", bad_paths_arg)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            store.claim("", ["a.py"])
        with self.assertRaises(ValueError):
            store.release("   ", ["a.py"])

    def test_symlink_escapes_loops_and_intra_repo_canonicalization(self) -> None:
        store = Store(self.root)
        with tempfile.TemporaryDirectory() as outside_tmp:
            outside = Path(outside_tmp).resolve()
            outside_file = outside / "secret.txt"
            outside_file.write_text("secret", encoding="utf-8")

            # 1. Direct symlink to external file.
            os.symlink(outside_file, self.root / "ext_file.txt")
            # 2. Symlink to external directory (for existing and non-existent child).
            os.symlink(outside, self.root / "ext_dir")
            # 3. Relative broken symlink escaping root.
            os.symlink("../../outside_missing.py", self.root / "broken_escape.py")
            # 4. Symlink bouncing outside root and back in via external symlink.
            bounce = outside / "bounce_back"
            os.symlink(self.root, bounce)
            os.symlink(bounce, self.root / "bounce_link")
            # 5. Symlink pointing into .git and .agentmesh.
            (self.root / ".git").mkdir()
            (self.root / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")
            os.symlink(".git/HEAD", self.root / "sneaky_git")
            os.symlink(".agentmesh", self.root / "sneaky_mesh")
            # 6. Symlink loop.
            os.symlink("loop_b", self.root / "loop_a")
            os.symlink("loop_a", self.root / "loop_b")
            # 7. Symlink to project root itself.
            os.symlink(self.root, self.root / "self_root")
            # 8. Regular file traversed as directory.
            (self.root / "plain.txt").write_text("ok", encoding="utf-8")

            for bad in [
                "ext_file.txt",
                "ext_dir/secret.txt",
                "ext_dir/new_file.py",
                "broken_escape.py",
                "bounce_link/plain.txt",
                "sneaky_git",
                "sneaky_mesh/store.db",
                "loop_a",
                "self_root",
                "plain.txt/child.py",
                "plain.txt/../other.py",
            ]:
                with self.assertRaises(ValueError, msg=f"Expected symlink rejection for {bad!r}"):
                    store.claim("codex", ["safe.py", bad])

            self.assertEqual(store.claims(), {})

            # 9. Valid intra-repo symlink (relative, raw absolute, resolved absolute) canonicalizes.
            (self.root / "pkg").mkdir()
            (self.root / "pkg" / "real.py").write_text("x = 1\n", encoding="utf-8")
            os.symlink("pkg/real.py", self.root / "rel_alias.py")
            os.symlink(self.root / "pkg" / "real.py", self.root / "abs_alias.py")
            os.symlink(self.root.resolve() / "pkg" / "real.py", self.root / "canon_alias.py")

            store.claim("codex", ["rel_alias.py"])
            self.assertEqual(store.claims(), {"pkg/real.py": "codex"})
            # Another owner cannot claim via real path or another alias.
            with self.assertRaises(ValueError):
                store.claim("gemini", ["pkg/real.py"])
            with self.assertRaises(ValueError):
                store.claim("gemini", ["abs_alias.py"])
            with self.assertRaises(ValueError):
                store.claim("gemini", ["canon_alias.py"])
            # Same owner can release via alias.
            store.release("codex", ["canon_alias.py"])
            self.assertEqual(store.claims(), {})

    def test_multithreaded_concurrent_posts_and_claims(self) -> None:
        store = Store(self.root)
        workers = 10
        msgs_per_worker = 15
        barrier = threading.Barrier(workers)

        def post_worker(idx: int) -> list[int]:
            barrier.wait()
            return [
                store.post(f"agent-{idx}", "all", f"entry {idx}:{n}", kind="message")
                for n in range(msgs_per_worker)
            ]

        with ThreadPoolExecutor(max_workers=workers) as pool:
            all_ids = [i for batch in pool.map(post_worker, range(workers)) for i in batch]

        total = workers * msgs_per_worker
        self.assertEqual(sorted(all_ids), list(range(1, total + 1)))
        timeline = store.read(after=0, limit=total + 10)
        self.assertEqual(len(timeline), total)
        self.assertEqual([e["id"] for e in timeline], list(range(1, total + 1)))

        # Contend on overlapping multi-file batches simultaneously.
        claim_barrier = threading.Barrier(workers)
        shared_batch = ["shared.py", "core.py", "utils.py"]

        def claim_worker(idx: int) -> str:
            claim_barrier.wait()
            local_store = Store(self.root)
            try:
                local_store.claim(f"agent-{idx}", [f"private_{idx}.py", *shared_batch])
                return f"agent-{idx}"
            except ValueError:
                return ""

        with ThreadPoolExecutor(max_workers=workers) as pool:
            winners = [w for w in pool.map(claim_worker, range(workers)) if w]

        self.assertEqual(len(winners), 1)
        winner = winners[0]
        winner_idx = int(winner.split("-")[1])
        expected = {p: winner for p in [f"private_{winner_idx}.py", *shared_batch]}
        self.assertEqual(store.claims(), expected)

    def test_multiprocess_concurrent_init_post_and_claim_race(self) -> None:
        ctx = multiprocessing.get_context("spawn")
        # 1. Concurrent Store(root) init + posting across fresh processes.
        fresh_root = self.root / "mp_proj"
        fresh_root.mkdir()
        with ctx.Pool(processes=4) as pool:
            results = pool.starmap(
                _mp_init_and_post,
                [(str(fresh_root), wid, 10) for wid in range(4)],
            )
        all_ids = sorted(i for batch in results for i in batch)
        self.assertEqual(all_ids, list(range(1, 41)))
        self.assertEqual(len(Store(fresh_root).read(limit=100)), 40)

        # 2. Simultaneous multi-process claim race with overlapping files.
        ready_queue = ctx.Queue()
        start_event = ctx.Event()
        result_queue = ctx.Queue()
        procs = []
        for idx in range(5):
            owner = f"worker-{idx}"
            paths = [f"exclusive_{idx}.py", "contested_a.py", "contested_b.py"]
            p = ctx.Process(
                target=_mp_race_claim,
                args=(str(fresh_root), owner, paths, ready_queue, start_event, result_queue),
            )
            p.start()
            procs.append(p)

        for _ in procs:
            ready_queue.get(timeout=10)
        start_event.set()

        outcomes = [result_queue.get(timeout=15) for _ in procs]
        for p in procs:
            p.join(timeout=10)
            self.assertEqual(p.exitcode, 0)

        errors = [o for o in outcomes if o[1] == "error"]
        self.assertEqual(errors, [])
        winners = [o[0] for o in outcomes if o[1] == "ok"]
        conflicts = [o[0] for o in outcomes if o[1] == "conflict"]
        self.assertEqual(len(winners), 1)
        self.assertEqual(len(conflicts), 4)

        winner = winners[0]
        winner_idx = int(winner.split("-")[1])
        self.assertEqual(
            Store(fresh_root).claims(),
            {
                "contested_a.py": winner,
                "contested_b.py": winner,
                f"exclusive_{winner_idx}.py": winner,
            },
        )


if __name__ == "__main__":
    unittest.main()
