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

> **Want a workspace with project history?** [Tape for Windows](https://github.com/tape111/Tape) adds persistent project chats, open discussion and individual task retries. [Desktop guide](https://github.com/tape111/Tape/blob/main/docs/guide.en.md)

## Engine support

| Engine | Status | How to use it |
| --- | --- | --- |
| Codex | **Supported** | Coordinate work in the current chat or ask a separate Codex worker for an independent review. |
| Antigravity | **Supported** | Pick a model available in the local client for a task or review. |
| DeepSeek Harness | **Supported** | Inspect code, propose edits or join a Council or Meeting. |
| OpenCode | **Supported** | Use a configured provider and optionally specify a model by ID. |
| Claude Code | **Verification pending** | The CLI adapter is available. The full workflow still needs verification. |

The plugin uses your existing client sign-ins. [Setup requirements and engine IDs](docs/guide.en.md#engine-support)

## Inside the tracks panel

These screenshots replay real tasks in the Chinese v0.6.0 panel. Select a heading to switch views or an image to see it full size.

<details name="tape-plugin-screens" open>
  <summary><strong>Lead</strong> &nbsp;·&nbsp; Review proposed tests, independent feedback and verification results in one track.</summary>
  <p align="center"><a href="assets/screens/lead.png"><img src="assets/screens/lead.png" width="100%" alt="Lead · Review proposed tests, independent feedback and verification results in one track."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Council</strong> &nbsp;·&nbsp; Switch reviewers to compare initial proposals, peer feedback and final positions.</summary>
  <p align="center"><a href="assets/screens/council.png"><img src="assets/screens/council.png" width="100%" alt="Council · Switch reviewers to compare initial proposals, peer feedback and final positions."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>Meeting</strong> &nbsp;·&nbsp; Follow the speakers in order and review the host’s decisions and next steps.</summary>
  <p align="center"><a href="assets/screens/meeting.png"><img src="assets/screens/meeting.png" width="536" alt="Meeting · Follow the speakers in order and review the host’s decisions and next steps."></a></p>
</details>

<details name="tape-plugin-screens">
  <summary><strong>File review</strong> &nbsp;·&nbsp; Compare each proposed edit with the original and see who suggested it before writing.</summary>
  <p align="center"><a href="assets/screens/diff.png"><img src="assets/screens/diff.png" width="731" alt="File review · Compare each proposed edit with the original and see who suggested it before writing."></a></p>
</details>

## Pick a workflow

| Mode | When to use it | Try this in Codex |
| --- | --- | --- |
| Lead | Check different files in parallel | Use Tape to have Codex trace startup and OpenCode inspect configuration. Return file paths and leave files unchanged. |
| Council | Get two rounds of review | Use Tape Council to have two reviewers assess migration risks independently, then challenge each other. Explain what changed and where they still disagree. |
| Meeting | Build on the previous speaker’s findings | Start a Tape meeting. Have DeepSeek identify a failure and Codex design a test for it. Record the minutes. |

## Install and try it

On Windows, install Git, Node.js 22.13+, a plugin-capable Codex CLI and at least one authorized engine. Add the Tape marketplace directly from GitHub in PowerShell.

~~~powershell
codex plugin marketplace add https://github.com/tape111/Tape-Plugin.git
codex plugin add tape@tape-local
codex plugin list --marketplace tape-local --json
~~~

Already using `tape-local`? Check its source with `codex plugin marketplace list` first. [Install from a ZIP instead](docs/guide.en.md#install-in-codex).

After installation or an upgrade, start a new Codex chat. Preview the run without calling a model.

> Use `$tape:tape-review` to check whether Codex and DeepSeek can join a two-round Council. Tell me the maximum number of calls. Do not dispatch anyone yet.

The panel shows each member’s reply, proposed changes and the reason for a skipped round. If it stays closed, use the `sidebar` link in the same receipt to view the run without dispatching again. [Tracks and approvals](docs/guide.en.md#preview-track-and-review-changes)

Read-only reviewers may send project excerpts to the selected providers. The detailed panel stores tasks and replies in a local temporary folder. Use `--tracks` for status only. [Accounts and data](docs/guide.en.md#accounts-data-and-permissions) · [Other hosts](docs/guide.en.md#other-hosts) · [License](LICENSE)
