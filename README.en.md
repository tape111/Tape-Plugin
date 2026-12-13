<p align="center"><img src="assets/tape-plugin.svg" width="100%" alt="Tape Plugin · Lead, Council, Meeting"></p>

<p align="center">
  <strong>Delegate tasks, compare reviews and run meetings in your current Codex chat.</strong><br>
  Pick reviewers or let Codex choose. Members work read-only. The host handles approvals, edits and verification.<br>
  <strong>No Tape account or desktop app required.</strong>
</p>

<p align="center">
  <a href="https://github.com/tape111/Tape-Plugin/releases/download/v0.6.1/Tape-Plugin-0.6.1.zip"><strong>Download v0.6.1 · ZIP</strong></a> &nbsp;·&nbsp;
  <a href="#install-and-try-it">Install</a> &nbsp;·&nbsp;
  <a href="docs/guide.en.md">Guide</a> &nbsp;·&nbsp;
  <a href="https://github.com/tape111/Tape-Plugin/releases/download/v0.6.1/SHA256SUMS.txt">SHA-256</a> &nbsp;·&nbsp;
  <a href="README.md" lang="zh-CN">中文</a>
</p>

> **Want a workspace with project history?** [Tape for Windows](https://github.com/tape111/Tape) adds persistent project chats, open discussion and individual task retries. [Desktop guide](https://github.com/tape111/Tape/blob/main/docs/guide.en.md) · Each private repository requires access.

## Engine support

| Engine | Status | Capabilities and test coverage |
| --- | --- | --- |
| Codex | **Supported** | Can host a run or review work as a member. Tested alongside DeepSeek in Lead. |
| Antigravity | **Supported** | Select a model and reasoning effort. Quota errors are reported without switching models. |
| DeepSeek Harness | **Supported** | Tested in Lead, file proposals, two-round Council and single-speaker Meeting. Defaults to Flash at low effort. |
| OpenCode | **Supported** | Big Pickle completed a read-only Lead task. Native reads may count only as tool calls. |
| Claude Code | **Verification pending** | The adapter is included. End-to-end testing with a live account is still pending. |

The plugin uses your existing local authorizations. Providers determine model access and pricing. [Setup and verification details](docs/guide.en.md#engine-support)

## Inside the tracks panel

These screenshots replay real tasks in the Chinese v0.6.0 panel. Select a heading to switch views or an image to see it full size.

<details name="tape-plugin-screens" open>
  <summary><strong>Lead</strong> &nbsp;·&nbsp; DeepSeek proposed two boundary tests. Codex checked the expected values. The host applied the change and all 11 tests passed.</summary>
  <p align="center"><a href="assets/screens/lead.png"><img src="assets/screens/lead.png" width="100%" alt="Lead · DeepSeek proposed two boundary tests. Codex checked the expected values. The host applied the change and all 11 tests passed."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Council</strong> &nbsp;·&nbsp; Two DeepSeek reviewers compared their first answers with the peer review. Both recommended changes to the color picker.</summary>
  <p align="center"><a href="assets/screens/council.png"><img src="assets/screens/council.png" width="100%" alt="Council · Two DeepSeek reviewers compared their first answers with the peer review. Both recommended changes to the color picker."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Meeting</strong> &nbsp;·&nbsp; One DeepSeek speaker checked a sample test report. The host recorded the decision and the two outstanding tests.</summary>
  <p align="center"><a href="assets/screens/meeting.png"><img src="assets/screens/meeting.png" width="536" alt="Meeting · One DeepSeek speaker checked a sample test report. The host recorded the decision and the two outstanding tests."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>File review</strong> &nbsp;·&nbsp; The host inspects a proposed fix for fractional pixel boundaries before writing the file.</summary>
  <p align="center"><a href="assets/screens/diff.png"><img src="assets/screens/diff.png" width="731" alt="File review · The host inspects a proposed fix for fractional pixel boundaries before writing the file."></a></p>
</details>

## Pick a workflow

| Mode | When to use it | Try this in Codex |
| --- | --- | --- |
| Lead | Check different files in parallel | Use Tape to have Codex trace startup and OpenCode inspect configuration. Return file paths and leave files unchanged. |
| Council | Get two rounds of review | Use Tape Council to have two reviewers assess migration risks independently, then challenge each other. Explain what changed and where they still disagree. |
| Meeting | Build on the previous speaker’s findings | Start a Tape meeting. Have DeepSeek identify a failure and Codex design a test for it. Record the minutes. |

## Install and try it

On Windows, prepare Node.js 22.13+, a plugin-capable Codex CLI and at least one authorized engine. Verify the ZIP against its SHA-256 checksum, then extract the entire archive to a permanent folder. Open PowerShell in the folder containing `.agents` and `plugins`.

~~~powershell
codex plugin marketplace add (Get-Location).Path
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

After installation or an upgrade, start a new Codex chat. Preview a run before spending any model quota.

> Use `$tape:tape-review` to check whether Codex and DeepSeek can join a two-round Council. Tell me the maximum number of calls. Do not dispatch anyone yet.

The panel shows each member’s reply, proposed changes and the reason for a skipped round. If it stays closed, use the `sidebar` link in the same receipt to view the run without dispatching again. [Tracks and approvals](docs/guide.en.md#preview-track-and-review-changes)

Read-only reviewers may send project excerpts to the selected providers. The detailed panel stores tasks and replies in a local temporary folder. Use `--tracks` for status only. [Accounts and data](docs/guide.en.md#accounts-data-and-permissions) · [Other hosts](docs/guide.en.md#other-hosts) · [License](LICENSE)
