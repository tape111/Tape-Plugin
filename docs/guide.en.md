# Tape Plugin · User guide

[Home](../README.en.md) · [v0.6.1](https://github.com/tape111/Tape-Plugin/releases/tag/v0.6.1) · [中文](guide.md)

> **Prefer a dedicated workspace?** [Tape for Windows](https://github.com/tape111/Tape) adds persistent projects, chat, full meetings and a visual workbench. [Desktop guide](https://github.com/tape111/Tape/blob/main/docs/guide.en.md)

**No Tape account or desktop installation is required.** The plugin uses your existing client sign-ins. Provider permissions and pricing apply.

## Engine support

On Windows x64, name the engine and model you want or let the host choose. If you use a script, set `agent` to one of these IDs.

| Engine | ID | Status | How to use it |
| --- | --- | --- | --- |
| Codex | `codex` | Supported | The current Codex chat can delegate an independent review to another Codex worker. |
| Antigravity | `anti` | Supported | Pick a model available in the local client. Use its full ID in scripts. |
| DeepSeek Harness | `dsh` | Supported | Use the authorized local client. Set `model` to request a specific model. |
| OpenCode | `opencode` | Supported | Requires OpenCode 2.x from 2.4 onward with ACP session deletion. Use the full `provider/model` ID. |
| Claude Code | `claude` | Verification pending | The CLI adapter is available. The full workflow still needs verification. |

**Reading a receipt.** `reported` means a member returned an answer. `verified` indicates that the plugin also recorded a successful read. Check the cited files and the host’s findings before accepting a conclusion.

## Install in Codex

Use Node.js 22.13+, a Codex CLI with plugin support, and at least one configured local engine. This build was tested on Windows x64.

**Install from GitHub.** With Git installed, use PowerShell to add Tape as a marketplace. If `tape-local` already exists, check its source with `codex plugin marketplace list` before adding it again.

~~~powershell
codex plugin marketplace add https://github.com/tape111/Tape-Plugin.git
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

Start a new Codex chat to load Tape.

**Install from a ZIP or checkout.** Install directly from this revision, or use `Tape-Plugin-0.6.1.zip`. Check its SHA-256 against the [release checksum](https://github.com/tape111/Tape-Plugin/releases/download/v0.6.1/SHA256SUMS.txt), then extract the whole archive to a permanent location. In PowerShell, open the folder containing `.agents` and `plugins`. A Git clone works too. Both include the built script.

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

If you used an earlier preview, first check the existing source with `codex plugin marketplace list`. Keep the marketplace folder in place. Start a new conversation after upgrading. An older chat may still use a panel that does not recognize Meeting and stays on “Waiting”. The screenshots below replay real tasks in the Chinese v0.6.0 interface.

**Lead** distributes 1–5 tasks with up to two concurrent requests per engine. Name an engine and model or let the host choose. A Codex host can also call a Codex worker. Workers are independent by default. Set `dependsOn: [1]` on a later worker to receive a bounded excerpt from the first worker. Dependencies use one-based indices and must point to earlier workers. Failed prerequisites skip dependent reviews.

> Use $tape:tape-review to investigate startup failures. Ask Codex to review entry points and OpenCode to inspect configuration. Report the evidence and wait before editing.

Lead · Review proposed tests, independent feedback and verification results in one track.

<p align="center"><a href="../assets/screens/lead.png"><img src="../assets/screens/lead.png" width="100%" alt="Lead · Review proposed tests, independent feedback and verification results in one track."></a></p>

**Meeting** (`meeting`) gives 1–5 participants one turn each in the order supplied. Each participant can read up to 1,800 characters from each earlier successful reply. A failed speaker does not prevent later independent turns. Check availability before dispatch. The host records decisions, dissent and next steps with `--record`. Use the desktop app for open-ended discussion.

> Use $tape:tape-review for a meeting. Ask DeepSeek to identify a failure case, then Codex to suggest a test using that example. Show this meeting’s tracks and summarize the decision.

**If the panel is missing**, use the exact `panel.arguments.runId` returned by `--plan` for `tape_panel`. A busy host may show it inline or keep it collapsed. Open the same run’s `sidebar` URL as a fallback. A desktop meeting has its own identifier. The most recent plugin track may belong to another task. Avoid resubmitting the request.

Meeting · Follow the speakers in order and review the host’s decisions and next steps.

<p align="center"><a href="../assets/screens/meeting.png"><img src="../assets/screens/meeting.png" width="536" alt="Meeting · Follow the speakers in order and review the host’s decisions and next steps."></a></p>

**Council** (`council` or `discussion`) starts with 2–5 reviewers. Successful reviewers see up to 1,800 characters of each successful first answer and can revise their conclusions. If fewer than two usable answers arrive, the second round is skipped. Only explicit second-round stances count as votes. Votes cannot authorize a change.

> Use $tape:tape-review to have two available models evaluate the migration, then review each other's answers. Summarize agreement, differences and missing evidence.

Council · Switch reviewers to compare initial proposals, peer feedback and final positions.

<p align="center"><a href="../assets/screens/council.png"><img src="../assets/screens/council.png" width="100%" alt="Council · Switch reviewers to compare initial proposals, peer feedback and final positions."></a></p>

**If the second round is skipped**, the panel shows how many first-round answers qualified and why. Peer review requires at least two complete answers. Reviewers assess only their own assignment in the current round. Prohibited actions, host verification and later rounds are outside that scope. An explicit report of missing required work still excludes the reviewer.

The host can inspect `summary.council` for the eligible count, minimum and skipped track IDs. The `results` and `summary.attention` entries preserve the original `declaredOutcome`, the plugin’s `reasonCode` and any `missingRequirement` provided by the reviewer. The status-only panel excludes that free text.

## Preview, track and review changes

Preview the same JSON with `--plan` before running it. This local check reports detected members, unavailable engines, excerpt sharing and the maximum number of worker invocations. Actual provider requests and charges can vary. A discussion needs two detected workers to start. The default time limit is 600 seconds. Set `timeoutSeconds` to an integer from 10 to 3600.

For single or multi-worker runs in Codex Desktop, call `tape_panel` with the preflight `ticket` as the run ID before dispatch, then submit the same JSON once with `--workbench <ticket>`. Reuse of an existing track directory is refused. Never resubmit an ambiguous run. The host controls where the panel opens. The global `tape_open` entry shows up to 12 recent local runs. Switch between four layouts, focus a member, filter issues or compare both Council rounds. Jump from the Lead file list to a diff and its sources, or select and copy excerpts from Council without another model call.

The interactive `sidebar` file URL uses the same components in the right browser panel if the MCP panel is unavailable. The `tracks` file is a script-free alternative. No network listener is required. Only the host may act on an approved change.

For an inline card call `tape_tracks` with the run ID. The detailed workbench saves bounded tasks, tool events, replies, file diffs and host receipts in temporary files (`details.json` and `sidebar.html`). The panel reads details through tool result `_meta`. Redaction is best effort. Use `--tracks` for a status-only view of sensitive work. The `board` snapshot, recent list and `tracks.html` contain only status data.

For a read-only run, omit the top-level `proposalFiles` or pass `[]`. Both disable all proposals. Use the top-level `proposalFiles` for 1–8 exact project-relative change targets. Give each worker its own subset of `proposalFiles`. On a worker, an empty array disables submissions and omission inherits the global list. This does not restrict reads. Workers submit structured changes through a tool. The plugin checks original text and scope, groups duplicates and flags conflicts. Council only collects final-round requests. Legacy text fallback cannot override a tool refusal. Timed-out submissions remain separate in `proposals.held` for review.

File review · Compare each proposed edit with the original and see who suggested it before writing.

<p align="center"><a href="../assets/screens/diff.png"><img src="../assets/screens/diff.png" width="731" alt="File review · Compare each proposed edit with the original and see who suggested it before writing."></a></p>

The host reviews, integrates and tests within existing permissions. If a decision is needed, use `tape_confirm` once with the report's `confirmation.handle`. Supported MCP clients can return full, partial or no consent in one form. Encrypted action labels and digests are stored separately. Keep raw output private. Handles expire after 15 minutes and form requests time out after two minutes. Cancellation, timeout and refusal grant nothing. Codex approval settings can affect whether a form appears. Leave the batch pending if there is no explicit selection. No tool applies edits or grants sandbox permissions. After verifying results, send `{"summary":"Work performed","checks":"Observed results"}` to `node $entry --record <runId>` once for a finished workbench. Refresh to see the receipt.

## Accounts, data and permissions

The plugin uses locally authorized Codex CLI, Antigravity, DeepSeek Harness, OpenCode or Claude Code clients. Detection alone cannot verify account access. Codex workers use ephemeral threads with native memory off. The host chat follows host settings. Stock DSH and Anti store sessions separately. Anti uses compatible system credentials when available. Claude requests no session persistence or auto memory. OpenCode removes only the newly created session on completion. Interrupted runs may leave records. Custom profiles, caches and plugins may be shared. Selected providers may receive project context and Meeting, Council or dependency excerpts. Confirm that sharing is allowed and leave credentials out of prompts.

Workers can report blocked actions. The host decides whether to request approval and perform any changes. The optional local HTML tracks page shows engine names, rounds and status. It refreshes every two seconds until completion and stays in the temporary directory. Stop, retry and drag controls are not available in this build.

## Other hosts

Point to the extracted entry script and run it from the target project directory. The first command detects clients. The remaining commands preview the plan and run it if the check passes.

~~~powershell
$entry = 'C:\Tools\Tape-Plugin\plugins\tape\skills\tape-review\scripts\review.mjs'
node $entry --engines
$plan = '{"mode":"lead","prompt":"Locate the test entry point","workers":[{"agent":"codex"}],"timeoutSeconds":120}'
$preview = $plan | node $entry --plan | ConvertFrom-Json
if ($preview.canStart) { $plan | node $entry --workbench $preview.ticket }
~~~

Read and write UTF-8 JSON. Set `mode` to `lead`, `meeting`, `council` or `discussion`. Each worker has an `agent` of `codex`, `anti`, `dsh`, `opencode` or `claude` and optional `model` and `prompt` fields. Inspect each result's `status`, `outcome` and `evidence` even when the process exits successfully. The optional `tracks` path is also printed to stderr. Native plugin installation in other hosts is unverified.

## Development

The engine source and UI components are included. Maintainers can optionally run `node scripts/sync-desktop.mjs ../Tape` to refresh desktop icons, reels, signals, Council labels and styles. Inspect the diff before rebuilding. Rebuild after editing `src/plugin` or its dependencies, and commit the generated scripts for direct installation.

~~~powershell
npm.cmd ci --ignore-scripts
npm.cmd run verify
npm.cmd run package
~~~

The archive and checksums are written to `dist`. Automated tests cover dispatch, permission boundaries, receipts and panel refresh.

## Remove

~~~powershell
codex plugin remove tape@tape-local
codex plugin marketplace remove tape-local
~~~

Remove the marketplace only if it is no longer needed. These commands leave provider authorizations in place.
