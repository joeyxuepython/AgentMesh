"""Private, project-scoped IPC for the bundled Node worker pools."""
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import secrets
import select
import stat
import subprocess
import threading
import time

from antigravity import BridgeError

CORE = Path(__file__).resolve().parent / "bridge/dist/core.js"


def runtime(root):
    key = hashlib.sha256(os.fsencode(root.resolve()) + b"\0" + os.fsencode(CORE)).hexdigest()[:24]
    directory = Path("/tmp") / f"agentmesh-050-{os.getuid()}-{key}"
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise BridgeError("Unsafe runtime directory")
    return directory


def notify(root, directory, ticket):
    # The inherited flock is held throughout the lifetime of the core, including startup.
    lock = os.open(directory / "lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    control = directory / "control"
    try:
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                try:
                    fd = os.open(control, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
                except OSError as exc:
                    if exc.errno not in (errno.ENOENT, errno.ENXIO):
                        raise
                    time.sleep(0.03)
                    continue
            else:
                control.unlink(missing_ok=True)
                os.mkfifo(control, 0o600)
                fd = os.open(control, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW)
                try:
                    proc = subprocess.Popen(
                        ["node", str(CORE), str(directory), str(fd)], cwd=root,
                        pass_fds=(fd, lock), start_new_session=True,
                        env=dict(os.environ, AGENT_BRIDGE_MAX_DEPTH="1"),
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    threading.Thread(target=proc.wait, daemon=True).start()
                except BaseException:
                    os.close(fd)
                    raise
            try:
                if not stat.S_ISFIFO(os.fstat(fd).st_mode):
                    raise BridgeError("Unsafe control pipe")
                os.write(fd, ticket)
                return
            finally:
                os.close(fd)
        raise BridgeError("Core startup timeout")
    finally:
        os.close(lock)


class SharedLink:
    def __init__(self, root, role):
        if role not in ("codex", "gemini") or os.environ.get("AGENT_BRIDGE_DEPTH", "0") != "0":
            raise BridgeError("Invalid or nested dispatch")
        if not CORE.is_file():
            raise BridgeError("Build the bundled core with npm ci and npm run build in bridge/")
        self.closed = False
        self.seq = 0
        self.reader = self.writer = None
        directory = runtime(root)
        token = secrets.token_hex(16)
        req, res = (directory / (token + suffix) for suffix in (".in", ".out"))
        guards = []
        try:
            for path in (req, res):
                os.mkfifo(path, 0o600)
                guards.append(os.open(path, os.O_RDWR | os.O_NONBLOCK))
            self.reader = os.open(res, os.O_RDONLY | os.O_NONBLOCK)
            self.writer = os.open(req, os.O_WRONLY | os.O_NONBLOCK)
            notify(root, directory, f"{role} {token}\n".encode())
            if self.receive(time.monotonic() + 10) != {"ready": True}:
                raise BridgeError("Invalid core handshake")
        except BaseException:
            self.close()
            raise
        finally:
            for fd in guards:
                os.close(fd)
            req.unlink(missing_ok=True)
            res.unlink(missing_ok=True)

    def receive(self, deadline):
        data = bytearray()
        while len(data) < 16 * 1024 * 1024:
            if not select.select([self.reader], [], [], max(0, deadline-time.monotonic()))[0]:
                raise BridgeError("Core response timeout")
            chunk = os.read(self.reader, 65536)
            if not chunk:
                raise BridgeError("Core closed")
            if not data:
                chunk = chunk.lstrip(b"\n")
            data.extend(chunk)
            if data.endswith(b"\n"):
                return json.loads(data)
        raise BridgeError("Core reply too large")

    def call(self, name, **args):
        self.seq += 1
        payload = memoryview((json.dumps(dict(id=self.seq, name=name, args=args))+"\n").encode())
        deadline = time.monotonic() + 90
        try:
            while payload:
                if not select.select([], [self.writer], [], max(0, deadline-time.monotonic()))[1]:
                    raise BridgeError("Core write timeout")
                payload = payload[os.write(self.writer, payload):]
            reply = self.receive(deadline)
            if reply.get("id") != self.seq:
                raise BridgeError("Unexpected response ID")
        except (ValueError, OSError, BridgeError) as exc:
            self.close()
            raise BridgeError("Core disconnected. Verify task before retrying.") from exc
        if "error" in reply:
            raise BridgeError(reply["error"])
        return reply["result"]

    def close(self):
        if not self.closed:
            self.closed = True
            if self.writer is not None:
                try:
                    os.write(self.writer, b"close\n")
                except OSError:
                    pass
            for fd in (self.writer, self.reader):
                if fd is not None:
                    os.close(fd)
