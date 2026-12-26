"""One long-lived, bounded stdio connection to an installed agent-bridge-mcp."""
import os
import queue
import subprocess
import threading

from antigravity import BridgeError, Client


class Link:
    def __init__(self, root, script, timeout=45):
        if int(os.environ.get("AGENT_BRIDGE_DEPTH", "0")) != 0:
            raise ValueError("Nested bridge dispatch disabled")
        if not script.is_absolute() or not script.is_file():
            raise ValueError("Missing bridge script. Set --bridge-dir to its trusted dist directory")
        self.proc = subprocess.Popen(
            ["node", str(script)], cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            text=True, encoding="utf8", stderr=subprocess.DEVNULL,
            env=dict(os.environ, AGENT_BRIDGE_MAX_DEPTH="1"))
        self.client = Client(self.proc)
        self.timeout = timeout
        self.closed = False
        try:
            self._invoke(self.client.initialize)
        except Exception:
            self.close()
            raise

    def _invoke(self, fn, *args, **kwargs):
        # The stdio server serializes requests. Never retry a timed-out dispatch.
        result = queue.Queue()

        def work():
            try:
                result.put((True, fn(*args, **kwargs)))
            except Exception as exc:
                result.put((False, exc))

        self.reader = threading.Thread(target=work, daemon=True)
        self.reader.start()
        try:
            ok, value = result.get(timeout=self.timeout)
        except queue.Empty:
            self.proc.kill()
            self.close()
            raise BridgeError("Bridge timeout. Check worker before retrying.") from None
        if not ok:
            if self.proc.poll() is not None or str(value) == "Bridge closed" or not isinstance(value, BridgeError):
                self.close()
            if isinstance(value, BridgeError):
                raise value
            raise BridgeError("Invalid or closed bridge") from value
        return value

    def call(self, tool, **args):
        return self._invoke(self.client.call, tool, **args)

    def close(self):
        if self.closed:
            return
        self.closed = True
        if self.proc.poll() is None and not self.reader.is_alive():
            self.proc.stdin.close()
        try:
            self.proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.reader.join(timeout=1)
        if not self.reader.is_alive():
            self.proc.stdin.close()
            self.proc.stdout.close()
