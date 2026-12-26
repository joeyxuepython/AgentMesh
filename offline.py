"""Small deterministic reviewers for ordinary, single-path unified diffs."""
import json
import re
import sys

patch = sys.stdin.read().split("\nPATCH\n", 1)[1]
rows = []
path = line = None
for s in patch.splitlines():
    if s.startswith("diff --git "):
        path = line = None
    elif s.startswith("+++ b/") and line is None:
        path = s[6:]
    elif match := re.match(r"@@ -[0-9,]+ \+(\d+)", s):
        line = int(match[1])
    elif path and line is not None and s.startswith((" ", "+")):
        if s.startswith("+"):
            def flag(message, severity="warning"):
                rows.append(dict(file=path, line=line, severity=severity, message=message))
            if s.rstrip() != s:
                flag("Remove trailing whitespace.", "info")
            if sys.argv[1] == "debug" and "breakpoint()" in s:
                flag("Remove the interactive breakpoint.")
            if sys.argv[1] == "style" and s.startswith("+\t"):
                flag("Check tab indentation.")
        line += 1
print(json.dumps(rows))
