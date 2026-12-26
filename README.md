# AgentMesh

[中文指南](README.zh-CN.md) · MIT · Python 3.10+ · macOS and Linux

Review one Git patch with several command-line agents in parallel. See who flagged each issue and which reviews failed. No Python dependencies.

## Unified collaboration · v0.6.0

AgentMesh bundles the Antigravity ACP and Codex app-server adapters in one TypeScript core. Each host registers one Python stdio endpoint named `agentmesh`. Both endpoints use the same project SQLite journal. The first peer call starts a shared Node process for that user, checkout and project. The two worker pools start their respective CLIs on demand. Model workers still consume memory.

### Install or upgrade

Use Python 3.10+, Node 22+ and authenticated Codex and Antigravity CLIs. From a trusted checkout:

```sh
(cd bridge && npm ci --ignore-scripts && npm run build && npm test)
python3 -m unittest
python3 mesh_check.py
python3 register_mesh.py
python3 register_mesh.py --apply
```

The release runtime archive includes the compiled core and needs no npm install. The mailbox and offline demo work with Python alone. Both registrations must use the same absolute project root (default current directory, override with `--root`). Add `--edit` at registration for reserved edits. Existing default registrations load the new code on restart. Verify both registrations after updating. To remove them, run `codex mcp remove agentmesh` and `agy mcp remove agentmesh`.

Finish existing work before changing modes. After testing the unified entry, disable the old agy-agents server in Codex and the codex-bridge plugin in Antigravity if no other workflows depend on them. Restart both clients. Registration does not remove unrelated or legacy entries. The legacy flags `--host` (v0.4 prepare/record handoff) and `--standalone` (private external bridges) require the original installation. An explicit `mesh.py --bridge-dir` selects the latter.

### Verify the shared service

Call `mesh_info` in both hosts within five seconds. A matching corePid and different backends indicate sharing. A probe can start the core. The endpoints use private named pipes under a per-user project directory in /tmp, advisory locks and request IDs. No TCP listener. The core exits after five seconds without connections, plus disconnect detection and backend shutdown time. Finish tasks to release connections. If a call is interrupted, verify the remote task before retrying. Use only trusted local accounts and projects. Same-user processes are within the trust boundary. The first launcher supplies the runtime environment.

Run `python3 mesh_check.py --live both` for two real same-thread recall tests using model quota. The core integrates the local MIT agent-bridge-mcp adapters, originally inspired by [codex-app-server-mcp](https://github.com/j-pollack/codex-app-server-mcp).

### Workflow

1. Use `mesh_post` with text and kind (message, question, decision or task). Poll `mesh_read` with the last seen ID as after. Pages contain up to 100 shared entries. Posting alone does not wake the other agent.
2. Use `mesh_claim` with paths before editing and `mesh_release` afterwards. Check `mesh_claims` for conflicts. Reservations are atomic and advisory, scoped to role and project. They survive restarts. Use a single editor per role.
3. Use `mesh_start` with text to dispatch to the opposite backend. Poll `mesh_status` for replies and pending approvals or `mesh_events` with after for event pages. Use `mesh_send` to continue. Use `mesh_steer` to redirect (Antigravity cancels and resends), or `mesh_interrupt` to stop the current turn. Before sending or steering, the server saves the previous completed reply even without a status poll. For a complete transcript, wait for completion between prompts. A running turn can still be interrupted or superseded by the bridge.
4. After reconnecting, `mesh_resume` requests the saved thread from the backend. Recovery depends on backend retention. `mesh_finish` archives an idle worker and releases its reservations. One active peer thread per role and project. Default budget is 12 dispatches per server process and the unread worker watchdog is 180 seconds. Nested bridge dispatch is disabled.

**Recovering reservations after a crash.** Try `mesh_resume` and then `mesh_finish` first. If the worker has stopped and cannot be resumed, check the thread ID in `.agentmesh/codex-session.json`. Run `python3 mesh.py --root . --role codex --recover-worker THREAD_ID` with that exact ID. For Gemini use the gemini role and its corresponding file. Use `orphan` instead of the ID only if the session file is missing and you verified the worker stopped. This local command checks the session lock, removes that role's worker reservations and forgets its local resume pointer. It cannot stop remote work. Manual reservations persist until the owning role calls `mesh_release`.

The default requests Codex read-only or Antigravity plan mode. To enable development, register with `--apply --edit` and supply paths to `mesh_start`. This requests Codex workspace-write or Antigravity accept-edits. File lists are instructions, not an OS sandbox. Review changes before merging. Pending approvals can be inspected and declined with `mesh_decline` using request. In unified mode the Codex host can approve a single Antigravity request. Inspect the complete tool arguments in `mesh_status`, verify user authorization, then call `mesh_approve_once` with `request` set to requestId and `toolCallId` from params.toolCall.toolCallId. Only an explicit ACP allow_once option is accepted. Each subsequent command needs its own decision. After rebuilding, reconnect the MCP clients so the old core can exit.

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

The bundled review configuration uses Codex CLI and the integrated Antigravity adapter. Authenticate both CLIs and build the core first. Reviews run in isolated temporary directories and do not attach to existing chats.

```sh
# Synthetic discount regression. Uses live model quota.
python3 live_check.py
# Replace the path with your repository. Review the staged patch before sending.
git -C /path/to/repo diff --cached --no-ext-diff --no-textconv | python3 agentmesh.py --config reviewers.json --timeout 180 --html review.html --json
```

If you do not have the bridge, copy reviewers.json to reviewers.local.json and
remove the antigravity entry or replace it with a compatible command. The placeholders
`{python}` and `{agentmesh}` resolve to the current interpreter and project directory.
A blocked worker, pending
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
