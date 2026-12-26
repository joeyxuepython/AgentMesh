# AgentMesh

[中文指南](README.zh-CN.md) · MIT · Python 3.10+ · macOS and Linux

Review one Git patch with several command-line agents in parallel. See who flagged each issue and which reviews failed. No Python dependencies.

## Discuss a decision · v0.2.0

After cloning, run from the project root with authenticated Codex and Gemini CLIs.

```sh
python3 agentmesh.py --config discussion.json --discuss "Should a client retry timed-out reads by default?" --timeout 180 --html debate.html
# Fixed offline example, no model calls
python3 agentmesh.py --demo --discuss "Retry timed-out reads?" --json
```

Use `--config reviewers.json` for Codex and the configured Antigravity model via MCP.
Use `--discuss -` to read a question or patch from stdin (up to 128,000 bytes).
With no discussion flag the original patch review runs unchanged.

Each round runs two commands in parallel. Both see only completed rounds.
Independent proposals come first. Each middle round answers prior objections,
challenges an assumption and asks a question. The final round records answers,
revisions, common ground, causes of disagreement and a test for deciding.
Set `--rounds 3` through `6` (default 3). Three rounds cost six calls.
The topic and prior replies are shared with both providers. Only use trusted commands
and non-sensitive inputs. Tool restrictions in prompts are advisory.

Adapters receive instructions, a JSON field guide and a DATA line followed by
one JSON object on stdin. Return the exact fields in discussion.py as a JSON object
(each string 1–1200 characters). Each final verdict concerns the peer's last visible proposal.
Any disagree yields disputed, two agree votes yield self-reported agreement,
otherwise the result is uncertain. Simultaneous final replies may still differ.
Inspect both columns before deciding. Exit 0 means completed regardless of votes.
A failed turn stops further rounds, preserves partial results and exits 2.
Use a new HTML path. Discussion reports are standalone and separate from the review dashboard.

## Try it offline

```sh
git clone https://github.com/joeyxuepython/AgentMesh.git
cd AgentMesh
python3 agentmesh.py --demo
```

```text
AgentMesh | 2/2 completed
WARNING orders.py:2 [debug] Remove the interactive breakpoint.
INFO util.py:1 [debug, style] Remove trailing whitespace.
```

Two deterministic checkers inspect sample.diff. They illustrate attribution without accounts, network requests or model fees. They only handle simple Git patches.

## Interactive review report

Run `python3 agentmesh.py --demo --html demo.html` and open demo.html locally.
Filter by reviewer or severity, search messages and paths, switch languages or load a saved
JSON report. The HTML includes all findings and needs no server. Choose a new filename
each time. Keep reports private if they contain sensitive information.

## Review staged changes

The bundled configuration pairs Codex CLI with Antigravity via an existing
**agy-agents** stdio MCP server registered in Codex. This project does not install the
bridge. Authenticate both CLIs and check `codex mcp get agy-agents` locally.
The adapter uses the server command and arguments from the enabled entry, with
inherited environment and a temporary directory. Custom server env and cwd settings
are unsupported. Only use a bridge you trust. The adapter starts its own stdio session
and does not reuse a running chat or approve tool requests.

```sh
# Synthetic discount regression. Uses live model quota.
python3 live_check.py
# Replace the path with your repository. Review the staged patch before sending.
git -C /path/to/repo diff --cached --no-ext-diff --no-textconv | python3 agentmesh.py --config reviewers.json --timeout 180 --html review.html --json
```

If you do not have the bridge, copy reviewers.json to reviewers.local.json and
remove the antigravity entry or replace it with a compatible command. The placeholders
`{python}` and `{agentmesh}` resolve to the current interpreter and project directory.
The bridge requires agent_start, agent_result and agent_wait. A blocked worker, pending
approval or malformed response makes the review incomplete. No raw stderr is published.

Each command runs in a separate temporary directory with your environment. Use absolute paths for local scripts. Commands can access files, credentials and networks with your permissions. Only run trusted configurations. Inspect patches for secrets before sending them to providers. Reviews may incur charges. Treat model output as untrusted and verify suggestions manually. Never run a contributor's config with CI secrets.

## Adapter contract

A config maps 1–12 names to objects containing a command argument array and optional focus string. Up to four commands run concurrently. Each receives a UTF-8 instruction followed by a PATCH line and the diff on stdin. Write a JSON array to stdout, with [] for a clean review. Send logs to stderr, which is discarded.

```json
[{"file":"orders.py","line":2,"severity":"warning","message":"Remove the interactive breakpoint."}]
```

Use positive new-file line numbers. Findings merge when file, line and whitespace-normalized message match exactly. The highest severity wins. Reviewer names indicate matching reports, not independent verification. Paths and lines are not checked against the patch.

Exit 0 means no finding meets the threshold. Exit 1 means at least one does. Set --fail-on to info, warning or error (default). Exit 2 indicates invalid input or an incomplete review and takes precedence. Successful findings survive reviewer failures. Empty patches and patches larger than 128,000 bytes are rejected. Timeout is per command, in seconds.

## Contribute

Run `python3 -m unittest -v` from the repository root. Include a small synthetic regression case with bug fixes. For adapter issues, share CLI versions and sanitized output, excluding private code and tokens.
