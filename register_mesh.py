"""Register a trusted AgentMesh checkout with two local MCP hosts."""
import argparse
from pathlib import Path
import shlex
import subprocess
import sys


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--apply", action="store_true", help="Add/update the agentmesh entry on both hosts")
    cli.add_argument("--root", type=Path, default=Path.cwd())
    cli.add_argument("--edit", action="store_true", help="Enable explicitly reserved edit tasks")
    cli.add_argument("--standalone", action="store_true", help="Launch private bridges on demand")
    args = cli.parse_args()
    root = args.root.resolve(strict=True)
    if not root.is_dir():
        cli.error("Expected a project directory")
    script = Path(__file__).resolve().with_name("mesh.py")
    failures = []
    for host, role in [("codex", "codex"), ("agy", "gemini")]:
        cmd = [host, "mcp", "add", "agentmesh", "--", sys.executable,
               str(script), "--root", str(root), "--role", role]
        if args.standalone:
            cmd.append("--standalone")
        if args.edit:
            cmd.append("--edit")
        print(shlex.join(cmd), flush=True)
        if args.apply:
            try:
                subprocess.run(cmd, check=True)
            except (OSError, subprocess.CalledProcessError):
                failures.append(host)
    if failures:
        sys.exit("Registration failed for " + ", ".join(failures))


if __name__ == "__main__":
    main()
