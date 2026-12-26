# AgentMesh

[中文指南](README.zh-CN.md) · MIT · Python 3.10+ · macOS and Linux

Review one Git patch with several command-line agents in parallel. See who flagged each issue and which reviews failed. No Python dependencies.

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

## Review staged changes

Install and authenticate the CLIs you want to use. Inspect reviewers.json, copy it to a trusted location and edit the command arrays. The Codex and Antigravity examples are experimental. Verify stdin and JSON support with your installed versions on a nonsensitive patch first.

```sh
# Run from AgentMesh, replacing the path with your repository
git -C /path/to/repo diff --cached --no-ext-diff --no-textconv | python3 agentmesh.py --config reviewers.json --timeout 120 --json
```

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
