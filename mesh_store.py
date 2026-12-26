"""Persistent project-scoped SQLite collaboration journal and file claim store."""
from __future__ import annotations

from collections import deque
from collections.abc import Callable, Iterable
from contextlib import closing
from datetime import datetime, timezone
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import random
import sqlite3
import time
from typing import Any, TypeVar

STATE_DIR = ".agentmesh"
DB_FILENAME = "store.db"
RESERVED_NAMES = frozenset({".git", ".agentmesh"})
MAX_IDENTIFIER_CHARS = 128
MAX_TEXT_BYTES = 128_000
MAX_SYMLINK_HOPS = 40
BUSY_TIMEOUT_MS = 1_000
SQLITE_MAX_INT = (1 << 63) - 1
_QUERY_CHUNK_SIZE = 500
_RETRY_ATTEMPTS = 5

_T = TypeVar("_T")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _is_busy_error(exc: sqlite3.OperationalError) -> bool:
    msg = str(exc).lower()
    return "locked" in msg or "busy" in msg


def _validate_label(value: object, field: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{field} must be a non-empty string")
    if not value or not value.strip() or value != value.strip():
        raise ValueError(f"{field} must be a non-empty string without surrounding whitespace")
    if "\0" in value or "\r" in value or "\n" in value:
        raise ValueError(f"{field} contains forbidden control characters")
    if len(value) > MAX_IDENTIFIER_CHARS:
        raise ValueError(f"{field} exceeds {MAX_IDENTIFIER_CHARS} characters")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ValueError(f"{field} must be valid UTF-8") from exc
    return value


def _validate_text(value: object) -> str:
    if not isinstance(value, str):
        raise ValueError("text must be a non-empty string")
    if not value.strip():
        raise ValueError("text must not be empty")
    if "\0" in value:
        raise ValueError("text must not contain NUL bytes")
    try:
        encoded = value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise ValueError("text must be valid UTF-8") from exc
    if len(encoded) > MAX_TEXT_BYTES:
        raise ValueError(f"text exceeds {MAX_TEXT_BYTES} UTF-8 bytes")
    return value


def _validate_int(value: object, field: str, *, minimum: int) -> int:
    if type(value) is not int or value < minimum or value > SQLITE_MAX_INT:
        raise ValueError(f"{field} must be an integer >= {minimum}")
    return value


def _has_windows_drive(raw: str) -> bool:
    return len(raw) >= 2 and raw[0].isalpha() and raw[1] == ":"


class Store:
    """Project-scoped SQLite journal with atomic per-file exclusive reservations."""

    def __init__(self, root: Path | str) -> None:
        if not isinstance(root, (Path, str, os.PathLike)):
            raise ValueError("root must be a directory path")
        raw_str = os.fspath(root)
        if not isinstance(raw_str, str) or not raw_str.strip() or "\0" in raw_str:
            raise ValueError("root must be a valid directory path")
        root_path = Path(raw_str)
        if not root_path.exists() or not root_path.is_dir():
            raise ValueError(f"root must be an existing directory: {root_path}")

        self._raw_root = root_path.absolute()
        self.root = root_path.resolve(strict=True)
        self.state_dir = self.root / STATE_DIR
        self.db_path = self.state_dir / DB_FILENAME

        self._ensure_state_dir()
        self._init_db()
        self._ignore_case = self.db_path.with_name(DB_FILENAME.upper()).exists() and (
            self.db_path.samefile(self.db_path.with_name(DB_FILENAME.upper())))

    def __enter__(self) -> Store:
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    def close(self) -> None:
        """No-op hook; connections are scoped per operation for multi-thread/process safety."""

    def _ensure_state_dir(self) -> None:
        if self.state_dir.is_symlink():
            raise ValueError(f"{STATE_DIR} must not be a symlink")
        if self.state_dir.exists() and not self.state_dir.is_dir():
            raise ValueError(f"{STATE_DIR} exists and is not a directory")
        self.state_dir.mkdir(mode=0o700, exist_ok=True)
        if self.state_dir.is_symlink() or not self.state_dir.is_dir():
            raise ValueError(f"{STATE_DIR} is not a valid directory")
        for suffix in ("", "-wal", "-shm"):
            candidate = self.state_dir / f"{DB_FILENAME}{suffix}"
            if candidate.is_symlink():
                raise ValueError(f"Store file must not be a symlink: {candidate.name}")
        if self.db_path.exists() and self.db_path.is_dir():
            raise ValueError(f"Store database path is a directory: {self.db_path}")

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(
            self.db_path,
            timeout=BUSY_TIMEOUT_MS / 1000.0,
            isolation_level=None,
        )
        conn.execute(f"PRAGMA busy_timeout = {BUSY_TIMEOUT_MS}")
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA synchronous = NORMAL")
        return conn

    def _init_db(self) -> None:
        def setup() -> None:
            with closing(self._connect()) as conn:
                conn.execute("PRAGMA journal_mode = WAL")
                conn.execute("BEGIN IMMEDIATE")
                try:
                    conn.execute(
                        """
                        CREATE TABLE IF NOT EXISTS entries (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            sender TEXT NOT NULL,
                            recipient TEXT NOT NULL,
                            text TEXT NOT NULL,
                            kind TEXT NOT NULL,
                            created_at TEXT NOT NULL
                        )
                        """
                    )
                    conn.execute(
                        """
                        CREATE TABLE IF NOT EXISTS claims (
                            path TEXT PRIMARY KEY,
                            owner TEXT NOT NULL,
                            claimed_at TEXT NOT NULL
                        )
                        """
                    )
                    conn.execute("COMMIT")
                except Exception:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

        self._retry_busy(setup)

    def _retry_busy(self, action: Callable[[], _T]) -> _T:
        for attempt in range(_RETRY_ATTEMPTS):
            try:
                return action()
            except sqlite3.OperationalError as exc:
                if not _is_busy_error(exc) or attempt == _RETRY_ATTEMPTS - 1:
                    raise
                time.sleep(min(0.05, 0.002 * (attempt + 1)) * random.uniform(0.5, 1.5))
        raise RuntimeError("Unreachable retry loop termination")

    def _run_write(self, fn: Callable[[sqlite3.Connection], _T]) -> _T:
        def attempt() -> _T:
            with closing(self._connect()) as conn:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    result = fn(conn)
                    conn.execute("COMMIT")
                    return result
                except Exception:
                    if conn.in_transaction:
                        conn.execute("ROLLBACK")
                    raise

        return self._retry_busy(attempt)

    def _run_read(self, fn: Callable[[sqlite3.Connection], _T]) -> _T:
        def attempt() -> _T:
            with closing(self._connect()) as conn:
                return fn(conn)

        return self._retry_busy(attempt)

    def _normalize_path(self, raw: object) -> str:
        if not isinstance(raw, str):
            raise ValueError("Path must be a string")
        if not raw or not raw.strip():
            raise ValueError("Path must not be empty")
        if "\0" in raw or "\r" in raw or "\n" in raw:
            raise ValueError("Path contains forbidden control characters")
        try:
            raw.encode("utf-8")
        except UnicodeEncodeError as exc:
            raise ValueError("Path must be valid UTF-8") from exc

        if (
            raw.startswith(("/", "\\"))
            or os.path.isabs(raw)
            or _has_windows_drive(raw)
            or PurePosixPath(raw).is_absolute()
            or PureWindowsPath(raw).is_absolute()
        ):
            raise ValueError(f"Absolute path is not allowed: {raw!r}")
        if raw.endswith(("/", "\\")):
            raise ValueError(f"Directory-style path is not allowed: {raw!r}")

        raw_parts = raw.replace("\\", "/").split("/")
        if raw_parts and raw_parts[-1] == ".":
            raise ValueError(f"Directory-style path is not allowed: {raw!r}")

        queue: deque[str] = deque(raw_parts)
        cur = self.root
        hops = 0

        while queue:
            part = queue.popleft()
            if part in ("", "."):
                continue
            if cur != self.root and cur.exists() and not cur.is_dir():
                raise ValueError(f"Path traverses non-directory component: {raw!r}")
            if part == "..":
                if cur == self.root:
                    raise ValueError(f"Path escapes project root: {raw!r}")
                cur = cur.parent
                continue
            if part.lower() in RESERVED_NAMES:
                raise ValueError(f"Reserved path is not allowed: {raw!r}")

            nxt = cur / part
            try:
                is_link = nxt.is_symlink()
            except OSError as exc:
                raise ValueError(f"Invalid path: {raw!r}") from exc

            if is_link:
                hops += 1
                if hops > MAX_SYMLINK_HOPS:
                    raise ValueError(f"Symlink loop detected: {raw!r}")
                try:
                    target = os.readlink(nxt)
                except OSError as exc:
                    raise ValueError(f"Unreadable symlink: {raw!r}") from exc
                if not target or "\0" in target:
                    raise ValueError(f"Invalid symlink target: {raw!r}")

                if (
                    target.startswith(("/", "\\"))
                    or os.path.isabs(target)
                    or _has_windows_drive(target)
                    or PurePosixPath(target).is_absolute()
                    or PureWindowsPath(target).is_absolute()
                ):
                    target_path = Path(target)
                    if target_path.is_relative_to(self.root):
                        tail = target_path.relative_to(self.root).parts
                    elif target_path.is_relative_to(self._raw_root):
                        tail = target_path.relative_to(self._raw_root).parts
                    else:
                        raise ValueError(f"Symlink escapes project root: {raw!r}")
                    cur = self.root
                    for seg in reversed(tail):
                        queue.appendleft(seg)
                else:
                    target_parts = [seg for seg in target.replace("\\", "/").split("/") if seg]
                    for seg in reversed(target_parts):
                        queue.appendleft(seg)
                continue

            cur = nxt

        if cur == self.root or not cur.is_relative_to(self.root):
            raise ValueError(f"Path must resolve inside project root: {raw!r}")

        rel = cur.relative_to(self.root)
        if not rel.parts or any(seg.lower() in RESERVED_NAMES for seg in rel.parts):
            raise ValueError(f"Reserved path is not allowed: {raw!r}")
        if cur.is_dir():
            raise ValueError("Reserve individual files, not directories")
        return rel.as_posix()

    def _normalize_paths(self, paths: object) -> list[str]:
        if isinstance(paths, (str, bytes, bytearray)) or not isinstance(paths, Iterable):
            raise ValueError("paths must be a non-empty iterable of relative path strings")
        raw_list = list(paths)
        if not raw_list:
            raise ValueError("paths must not be empty")
        return list(dict.fromkeys(self._normalize_path(p) for p in raw_list))

    def _match_case(self, conn: sqlite3.Connection, paths: list[str]) -> list[str]:
        if not self._ignore_case:
            return paths
        known = {path.casefold(): path for path, in conn.execute("SELECT path FROM claims")}
        return list(dict.fromkeys(known.setdefault(p.casefold(), p) for p in paths))

    def _fetch_claims_for(
        self, conn: sqlite3.Connection, paths: list[str]
    ) -> dict[str, str]:
        existing: dict[str, str] = {}
        for i in range(0, len(paths), _QUERY_CHUNK_SIZE):
            chunk = paths[i : i + _QUERY_CHUNK_SIZE]
            placeholders = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"SELECT path, owner FROM claims WHERE path IN ({placeholders})",
                chunk,
            ).fetchall()
            for path, owner in rows:
                existing[path] = owner
        return existing

    def post(
        self,
        sender: str,
        recipient: str,
        text: str,
        kind: str = "message",
    ) -> int:
        """Append an entry to the shared collaboration timeline and return its integer ID."""
        clean_sender = _validate_label(sender, "sender")
        clean_recipient = _validate_label(recipient, "recipient")
        clean_text = _validate_text(text)
        clean_kind = _validate_label(kind, "kind")
        now = _utc_now()

        def write(conn: sqlite3.Connection) -> int:
            cursor = conn.execute(
                """
                INSERT INTO entries (sender, recipient, text, kind, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (clean_sender, clean_recipient, clean_text, clean_kind, now),
            )
            row_id = cursor.lastrowid
            if row_id is None:
                raise RuntimeError("Failed to retrieve inserted entry ID")
            return int(row_id)

        return self._run_write(write)

    def record_reply(self, role: str, peer: str, task: int, text: str) -> int:
        """Correlate a host report atomically, including retries after a restart."""
        task = _validate_int(task, "task", minimum=1)
        text = _validate_text(text)
        kind = f"host-reply-{task}"

        def write(conn: sqlite3.Connection) -> int:
            row = conn.execute(
                "SELECT sender, recipient, kind FROM entries WHERE id=?", (task,)
            ).fetchone()
            if not row or tuple(row) != (role, peer, "prepared"):
                raise ValueError("Unknown prepared task for this role")
            previous = conn.execute("SELECT id, text FROM entries WHERE kind=?", (kind,)).fetchone()
            if previous:
                if previous[1] != text:
                    raise ValueError("Task already has a different reply")
                return previous[0]
            cursor = conn.execute(
                "INSERT INTO entries(sender, recipient, text, kind, created_at) VALUES(?,?,?,?,?)",
                (peer, role, text, kind, _utc_now()),
            )
            return cursor.lastrowid

        return self._run_write(write)

    def read(self, after: int = 0, limit: int = 100) -> list[dict[str, Any]]:
        """Read timeline entries with id > after in ascending ID order."""
        clean_after = _validate_int(after, "after", minimum=0)
        clean_limit = _validate_int(limit, "limit", minimum=1)

        def query(conn: sqlite3.Connection) -> list[dict[str, Any]]:
            rows = conn.execute(
                """
                SELECT id, sender, recipient, text, kind
                FROM entries
                WHERE id > ?
                ORDER BY id ASC
                LIMIT ?
                """,
                (clean_after, clean_limit),
            ).fetchall()
            return [
                {
                    "id": row[0],
                    "sender": row[1],
                    "recipient": row[2],
                    "text": row[3],
                    "kind": row[4],
                }
                for row in rows
            ]

        return self._run_read(query)

    def claim(self, owner: str, paths: list[str]) -> None:
        """Atomically claim all paths for owner, allowing re-claims by the same owner."""
        clean_owner = _validate_label(owner, "owner")
        requested = self._normalize_paths(paths)
        now = _utc_now()

        def write(conn: sqlite3.Connection) -> None:
            normalized = self._match_case(conn, requested)
            existing = self._fetch_claims_for(conn, normalized)
            conflicts = {
                path: holder
                for path, holder in existing.items()
                if holder != clean_owner
            }
            if conflicts:
                detail = ", ".join(
                    f"{path} (claimed by {holder})"
                    for path, holder in sorted(conflicts.items())
                )
                raise ValueError(f"Claim conflict: {detail}")

            conn.executemany(
                """
                INSERT INTO claims (path, owner, claimed_at)
                VALUES (?, ?, ?)
                ON CONFLICT(path) DO UPDATE SET claimed_at = excluded.claimed_at
                WHERE claims.owner = excluded.owner
                """,
                [(path, clean_owner, now) for path in normalized],
            )

        self._run_write(write)

    def release(self, owner: str, paths: list[str]) -> None:
        """Atomically release owner's claims on paths; fail on conflict with another owner."""
        clean_owner = _validate_label(owner, "owner")
        requested = self._normalize_paths(paths)

        def write(conn: sqlite3.Connection) -> None:
            normalized = self._match_case(conn, requested)
            existing = self._fetch_claims_for(conn, normalized)
            conflicts = {
                path: holder
                for path, holder in existing.items()
                if holder != clean_owner
            }
            if conflicts:
                detail = ", ".join(
                    f"{path} (claimed by {holder})"
                    for path, holder in sorted(conflicts.items())
                )
                raise ValueError(f"Cannot release paths claimed by another owner: {detail}")

            to_delete = [path for path in normalized if path in existing]
            if to_delete:
                conn.executemany(
                    "DELETE FROM claims WHERE path = ? AND owner = ?",
                    [(path, clean_owner) for path in to_delete],
                )

        self._run_write(write)

    def release_worker(self, owner: str) -> int:
        """Caller holds this worker's session lock. Paths may have changed since claim."""
        if owner not in ("codex-worker", "gemini-worker"):
            raise ValueError("Expected a worker reservation owner")

        def write(conn: sqlite3.Connection) -> int:
            return conn.execute("DELETE FROM claims WHERE owner = ?", (owner,)).rowcount

        return self._run_write(write)

    def claims(self) -> dict[str, str]:
        """Return all active file reservations as {relative_path: owner}."""
        def query(conn: sqlite3.Connection) -> dict[str, str]:
            rows = conn.execute(
                "SELECT path, owner FROM claims ORDER BY path ASC"
            ).fetchall()
            return {path: owner for path, owner in rows}

        return self._run_read(query)
