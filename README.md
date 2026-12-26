# AgentMesh

[中文指南](README.zh-CN.md) · MIT · Python 3.10+ · macOS and Linux

Review one Git patch with several command-line agents in parallel. See who flagged each issue and which reviews failed. No Python dependencies.

## Persistent collaboration · v0.4.0

Run `python3 mesh_check.py` to exercise two independent MCP servers, bidirectional messages, file conflicts and restart recovery. This check and the project mailbox need only Python 3.10+ on macOS or Linux.

### Connect both hosts

From a trusted checkout, run `python3 register_mesh.py` to preview the commands. Run `python3 register_mesh.py --apply` to add or update the **agentmesh** entry in Codex and Antigravity, then restart both clients. The default project is the current directory. Pass `--root /absolute/project` to choose another. Both clients must use the same root. Each registration is independent, so check both if one fails. Remove with `codex mcp remove agentmesh` and `agy mcp remove agentmesh`.

### Reuse the host bridges (default since v0.4.0)

Restart both hosts after upgrading. No registration change is needed for standard installations. Each host owns its stdio connection. AgentMesh coordinates the handoff and never launches a private Node bridge in this mode.

1. Call `mesh_prepare(text)`. For edits, register with `--edit`, use `mesh_claim` first and pass the claimed canonical paths. Read-only is the default.
2. The host must invoke the returned tool with the returned arguments on its existing server (Codex uses `agy-agents`, Antigravity uses `codex-bridge`). The preparation result has `dispatched: false`. Stop if the bridge is missing. Do not retry uncertain dispatches.
3. Keep the worker and thread IDs in the host. Use its `agent_wait` or `agent_result`, handle approvals there and continue with `agent_send` if needed. Use `mesh_record(task, text)` for one final host-reported reply. Identical retries return the same journal ID. Reports are unverified.
4. Archive the idle worker via `agent_archive`, then release manual claims via `mesh_release`. If interrupted, verify the worker stopped before releasing. The preparation budget is per server process and does not constrain direct host calls.

### Standalone compatibility

Finish existing private sessions before upgrading or use `python3 register_mesh.py --apply --standalone` to retain the old tools. Passing an explicit `--bridge-dir` to mesh.py also selects standalone mode. The following private worker workflow and live smoke test apply only to standalone mode.

Live peer tasks additionally require Node 22+, both authenticated CLIs and the compatible agent-bridge-mcp build in `~/.local/share/agent-bridge-mcp/dist` (agy-mcp.js and codex-mcp.js). For another installation, append `--bridge-dir /absolute/dist` to the printed server commands. The server launches its own stdio bridge and reuses it during the host session. It does not attach to an existing chat. Run `python3 mesh_check.py --live both` for a quota-consuming two-turn recall check in each direction.

### Workflow

1. Use `mesh_post` with text and kind (message, question, decision or task). Poll `mesh_read` with the last seen ID as after. Pages contain up to 100 shared entries. Posting alone does not wake the other agent.
2. Use `mesh_claim` with paths before editing and `mesh_release` afterwards. Check `mesh_claims` for conflicts. Reservations are atomic and advisory, scoped to role and project. They survive restarts. Use a single editor per role.
3. Use `mesh_start` with text to dispatch to the opposite backend. Poll `mesh_status` for replies and pending approvals or `mesh_events` with after for event pages. Use `mesh_send` to continue. Use `mesh_steer` to redirect (Antigravity cancels and resends), or `mesh_interrupt` to stop the current turn. Before sending or steering, the server saves the previous completed reply even without a status poll. For a complete transcript, wait for completion between prompts. A running turn can still be interrupted or superseded by the bridge.
4. After reconnecting, `mesh_resume` requests the saved thread from the backend. Recovery depends on backend retention. `mesh_finish` archives an idle worker and releases its reservations. One active peer thread per role and project. Default budget is 12 dispatches per server process and the unread worker watchdog is 180 seconds. Nested bridge dispatch is disabled.

**Recovering reservations after a crash.** Try `mesh_resume` and then `mesh_finish` first. If the worker has stopped and cannot be resumed, check the thread ID in `.agentmesh/codex-session.json`. Run `python3 mesh.py --root . --role codex --recover-worker THREAD_ID` with that exact ID. For Gemini use the gemini role and its corresponding file. Use `orphan` instead of the ID only if the session file is missing and you verified the worker stopped. This local command checks the session lock, removes that role's worker reservations and forgets its local resume pointer. It cannot stop remote work. Manual reservations persist until the owning role calls `mesh_release`.

The default requests Codex read-only or Antigravity plan mode. To enable development, register with `--apply --standalone --edit` and supply paths to `mesh_start`. This requests Codex workspace-write or Antigravity accept-edits. File lists are instructions, not an OS sandbox. Review changes before merging. Pending approvals can be inspected and declined with `mesh_decline` using request. The server never grants a pending permission. Use the original host workflow for actions requiring approval.

Keep `.agentmesh/` private and excluded from version control in every project. It contains plaintext messages, task replies, reservations and thread IDs. Roles are local labels, not authentication. Use trusted projects, scripts and bridge installations only. Keep secrets out of prompts. Existing review and discussion commands continue to use their separate short-lived adapters.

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
