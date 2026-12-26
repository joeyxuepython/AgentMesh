"""Exercise both installed CLIs with a synthetic regression, never a user diff."""
import json
from pathlib import Path
import sys

import agentmesh

PATCH = """diff --git a/pricing.py b/pricing.py
--- a/pricing.py
+++ b/pricing.py
@@ -1,2 +1,2 @@
 def apply_discount(price, discount):
-    return price - discount
+    return price + discount
"""


def main():
    config = json.loads(Path(__file__).with_name("reviewers.json").read_text())
    report = agentmesh.run(config, PATCH, 180)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if report["failures"]:
        return 2
    if not any(f["file"] == "pricing.py" and f["line"] == 2 for f in report["findings"]):
        print("Both responded but neither located the regression.", file=sys.stderr)
        return 1
    print("Both reviewers responded. Check the discount finding above.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
