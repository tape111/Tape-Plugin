# Tape Plugin

Ask your current Codex session to coordinate independent reviews or a two-round discussion. Workers read the project and return evidence. The host handles decisions, approvals, edits and verification.

[Download v0.1.0 preview](https://github.com/tape111/Tape-Plugin/releases/tag/v0.1.0) · [中文](README.md) · [Apache-2.0](LICENSE)

**No Tape account or desktop installation is required.** Existing client authorizations, provider permissions, quotas and fees apply. Access to this private repository and its downloads requires GitHub permission.

## Install in Codex

Use Node.js 22.13+, a Codex CLI with plugin support, and at least one configured local engine. The preview was tested on Windows x64.

Download `Tape-Plugin-0.1.0.zip` from the release, check its SHA-256 against `SHA256SUMS.txt`, then extract the whole archive to a permanent location. In PowerShell, open the folder containing `.agents` and `plugins`. A Git clone works too. Both include the built script.

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

If you used an earlier preview, first check the existing source with `codex plugin marketplace list`. Keep the marketplace folder in place. Start a new conversation and try one of these prompts.

**Lead** distributes 1–5 tasks with up to two concurrent requests per engine. Name an engine and model or let the host choose. A Codex host can also call a Codex worker.

> Use $tape-review to investigate startup failures. Ask Codex to review entry points and OpenCode to inspect configuration. Report the evidence and wait before editing.

**Discussion** starts with 2–5 reviewers. Successful reviewers see up to 1,800 characters of each successful first answer and can revise their conclusions. If fewer than two usable answers arrive, the second round is skipped.

> Use $tape-review to have two available models evaluate the migration, then review each other's answers. Summarize agreement, differences and missing evidence.

## Accounts, data and permissions

The plugin uses locally authorized Codex CLI, Antigravity, DeepSeek Harness, OpenCode or Claude Code clients. Detection alone cannot verify account access. Clients may share native history, memory, plugins and quota. Selected providers may receive project context and discussion excerpts. Confirm that sharing is allowed and leave credentials out of prompts.

Workers can report blocked actions. The host decides whether to request approval and perform any changes. The optional local HTML tracks page shows engine names, rounds and status. It refreshes every two seconds until completion and stays in the temporary directory. Stop, retry and drag controls are not available in this preview.

## Other hosts

Point to the extracted entry script and run it from the target project directory. The first example detects clients. The second uses model quota.

~~~powershell
$entry = 'D:\Tape-Plugin\plugins\tape\skills\tape-review\scripts\review.mjs'
node $entry --engines
'{"mode":"lead","prompt":"Locate the test entry point","workers":[{"agent":"codex"}]}' | node $entry --tracks
~~~

Read and write UTF-8 JSON. Use `mode` of `lead` or `discussion`. Each worker has an `agent` of `codex`, `anti`, `dsh`, `opencode` or `claude` and optional `model` and `prompt` fields. Inspect each result's `status`, `outcome` and `evidence` even when the process exits successfully. The optional `tracks` path is also printed to stderr. Native plugin installation in other hosts is unverified.

## Development

The engine source is included. Rebuild after editing `src/plugin/review.ts` or its dependencies, and commit the generated script for direct installation.

~~~powershell
npm.cmd ci --ignore-scripts
npm.cmd run verify
npm.cmd run package
~~~

The archive and checksums are written to `dist`. Tests cover dispatch, permissions and the standalone script. The Codex CLI integration uses a local mock provider. Live collaboration across all five providers has not been tested.

## Remove

~~~powershell
codex plugin remove tape@tape-local
codex plugin marketplace remove tape-local
~~~

Remove the marketplace only if it is no longer needed. These commands leave provider authorizations in place.
